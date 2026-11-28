import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ready: vi.fn(), assist: vi.fn() }));
vi.mock('@agent/core/reasoning/judgment-provider-bootstrap', () => ({
  judgmentAssistReady: mocks.ready,
}));
vi.mock('@agent/core/reasoning/judgment-assist', async (load) => ({
  ...(await load<typeof import('@agent/core/reasoning/judgment-assist')>()),
  assistWithJudgment: mocks.assist,
}));
import { resolveSetupAskGuidanceWithJudgment } from './setup-ask-judgment.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.ready.mockReturnValue(true);
});

describe('ask lifecycle guidance and bounded judgment', () => {
  it.each([
    ['Kyberion 本体と話すには？', 'conversation'],
    ['チームのチャットで話すには？', 'channel'],
    ['成果物をどこで確認すればいいですか？', 'artifact'],
    ['別のエージェントや Kyberion と連携するには？', 'coordination'],
  ])('resolves a named choice without judgment (%s)', async (text, domain) => {
    expect((await resolveSetupAskGuidanceWithJudgment(text))?.routes[0]?.id).toBe(domain);
    expect(mocks.ready).not.toHaveBeenCalled();
    expect(mocks.assist).not.toHaveBeenCalled();
  });

  it.each([
    [
      'パイプラインの実行結果を確認するには？',
      'pipeline',
      'pnpm pipeline --result <run-id> --json',
    ],
    ['WorkItem の担当と引き継ぎを確認するには？', 'workitem', 'pnpm kyberion work list-items'],
  ])('offers a direct read command first for %s', async (text, domain, command) => {
    const route = (await resolveSetupAskGuidanceWithJudgment(text))?.routes[0];
    expect(route?.id).toBe(domain);
    expect(route?.inspection_commands[0]).toContain(command);
    expect(mocks.assist).not.toHaveBeenCalled();
  });

  it('opens the organization solution portfolio for an overview and keeps a single solution project in project guidance', async () => {
    const portfolio =
      await resolveSetupAskGuidanceWithJudgment('組織のソリューション一覧を見るには？');
    expect(portfolio?.routes[0]).toMatchObject({
      id: 'portfolio',
      inspection_commands: expect.arrayContaining([
        expect.stringContaining('pnpm organization status'),
      ]),
    });
    const project =
      await resolveSetupAskGuidanceWithJudgment('組織のソリューションプロジェクトを作るには？');
    expect(project?.routes[0]?.id).toBe('project');
    expect(mocks.assist).not.toHaveBeenCalled();
  });

  it('finds the reviewed TaskScenario by its catalog prompt without executing it', async () => {
    const guidance = await resolveSetupAskGuidanceWithJudgment(
      '問い合わせの見込み度と返信案を作ってもらう方法を教えて'
    );
    expect(guidance?.routes[0]?.inspection_commands).toContain(
      'pnpm task:run sales-inbound-response --dry-run'
    );
    expect(mocks.assist).not.toHaveBeenCalled();
    expect(
      await resolveSetupAskGuidanceWithJudgment('問い合わせの見込み度と返信案を作って')
    ).toBeUndefined();
  });

  it('keeps all choices without a hint or configured calibration', async () => {
    const noHint = await resolveSetupAskGuidanceWithJudgment('Kyberion を通して会話するには？');
    expect(mocks.ready).not.toHaveBeenCalled();
    mocks.ready.mockReturnValue(false);
    const withHint = await resolveSetupAskGuidanceWithJudgment(
      'Kyberion を通してチーム内で会話するには？'
    );
    expect(withHint).toEqual(noHint);
    expect(withHint?.clarification?.choices).toHaveLength(3);
    expect(mocks.assist).not.toHaveBeenCalled();
  });

  it.each(['channel', 'unclear', 'invalid'])(
    'annotates only a valid recommendation (%s)',
    async (answer) => {
      mocks.assist.mockImplementation(async (input) => {
        const value = input.accept([{ id: input.questions[0].id, value: answer }]);
        return { value: value ?? input.baseline };
      });
      const result = await resolveSetupAskGuidanceWithJudgment(
        'Kyberion を通して仮の顧客名とチーム内で会話するには？'
      );
      expect(result?.clarification?.choices).toHaveLength(3);
      expect(result?.verification).toBe('not_run');
      expect(result?.recommended?.domain).toBe(answer === 'channel' ? answer : undefined);
      expect(mocks.assist).toHaveBeenCalledWith(
        expect.objectContaining({
          state: '{"destination_hints":["team-chat"]}',
          tier: 'personal',
          timeoutMs: 250,
          requireCalibrated: true,
        })
      );
    }
  );

  it('explains why no recommendation was available and gives the first check', async () => {
    mocks.ready.mockReturnValue(false);
    const text = 'Kyberion を通してチーム内で会話するには？';
    expect((await resolveSetupAskGuidanceWithJudgment(text))?.explanation).toBeUndefined();
    expect((await resolveSetupAskGuidanceWithJudgment(text, true))?.explanation).toMatchObject({
      decision: 'assist_not_ready',
      domain: 'conversation',
      first_check: 'pnpm surfaces status',
    });
  });

  it('leaves actions to the ordinary ask path', async () => {
    expect(
      await resolveSetupAskGuidanceWithJudgment('別の Kyberion にメッセージを送ってください。')
    ).toBeUndefined();
    expect(mocks.ready).not.toHaveBeenCalled();
  });
});
