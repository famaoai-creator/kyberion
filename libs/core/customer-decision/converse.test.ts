import { describe, expect, it } from 'vitest';
import type { DecisionAgenda } from './model.js';
import { instantiateTemplate, loadDecisionTemplate } from './template.js';
import {
  buildHearingDialoguePrompt,
  deterministicFallbackTurn,
  parseAndValidateDialogueReply,
  runCustomerHearingTurn,
  type HearingConversationTurn,
  type HearingDraftSnapshot,
} from './converse.js';

const NOW = '2026-12-03T00:00:00.000Z';

function sampleAgenda(locale: 'ja' | 'en' = 'ja'): DecisionAgenda {
  return instantiateTemplate(loadDecisionTemplate('new-project-hearing'), {
    agendaId: 'agd-converse-1',
    tenantSlug: 'acme-corp',
    caseId: 'case-1',
    customer: 'acme',
    locale,
    now: NOW,
    from: 'Kyberion Team',
  });
}

describe('customer decision converse engine (HR-05)', () => {
  it('builds a toolless prompt containing only customer-visible agenda fields', () => {
    const agenda = sampleAgenda('en');
    // Inject internal fields that must never leak into the customer dialogue prompt.
    agenda.deal_id = 'INTERNAL-DEAL-SECRET-999';
    agenda.project_id = 'INTERNAL-PROJECT-SECRET-888';
    agenda.entries[0].our_decision = {
      value: 'internal_val',
      rationale: 'INTERNAL MARGIN NOTE',
      decision_id: 'D-0001',
    };
    const prompt = buildHearingDialoguePrompt({
      agenda,
      participant: { name: 'Alice', role: 'decider' },
      utterance: 'Hello',
      now: NOW,
    });
    expect(prompt).toContain(agenda.title);
    expect(prompt).toContain(agenda.entries[0].question);
    expect(prompt).not.toContain('INTERNAL-DEAL-SECRET-999');
    expect(prompt).not.toContain('INTERNAL-PROJECT-SECRET-888');
    expect(prompt).not.toContain('INTERNAL MARGIN NOTE');
    expect(prompt).not.toContain('D-0001');
  });

  it('strictly validates model JSON patches and drops unknown entries or invalid options', () => {
    const agenda = sampleAgenda('en');
    const raw = [
      '```json',
      JSON.stringify({
        reply_text: 'Got it, I updated the priority and goal.',
        expression: 'joy',
        focus_entry_id: 'target_users',
        draft_patches: [
          { entry_id: 'problem_goal', choice: 'free_text', text: 'Reduce manual intake time' },
          { entry_id: 'delivery_priority', choice: 'option', value: 'speed_first' },
          { entry_id: 'delivery_priority', choice: 'option', value: 'FORGED_OPTION' },
          { entry_id: 'unknown_entry_id', choice: 'free_text', text: 'Injected' },
          { entry_id: 'target_users', choice: 'approve' },
        ],
        escalation_note: 'Asked for binding quote',
        suggested_replies: ['Ops team', 'Sales team'],
        done_hint: false,
      }),
      '```',
    ].join('\n');

    const parsed = parseAndValidateDialogueReply(raw, agenda);
    expect(parsed).not.toBeNull();
    expect(parsed?.mode).toBe('model');
    expect(parsed?.expression).toBe('joy');
    expect(parsed?.focus_entry_id).toBe('target_users');
    expect(parsed?.draft_patches).toEqual([
      { entry_id: 'problem_goal', choice: 'free_text', text: 'Reduce manual intake time' },
      { entry_id: 'delivery_priority', choice: 'option', value: 'speed_first' },
    ]);
    expect(parsed?.escalation_note).toBe('Asked for binding quote');
    expect(parsed?.suggested_replies).toEqual(['Ops team', 'Sales team']);
  });

  it('uses the injected model backend and falls back cleanly on invalid output or error', async () => {
    const agenda = sampleAgenda('en');
    const validReply = await runCustomerHearingTurn({
      agenda,
      participant: { name: 'Bob', role: 'decider' },
      utterance: 'Automate monthly billing reconciliation.',
      now: NOW,
      backend: {
        name: 'mock-llm',
        prompt: async () =>
          JSON.stringify({
            reply_text: 'Noted. Who will use this workflow?',
            expression: 'listening',
            focus_entry_id: 'target_users',
            draft_patches: [
              {
                entry_id: 'problem_goal',
                choice: 'free_text',
                text: 'Automate monthly billing reconciliation.',
              },
            ],
            suggested_replies: [],
            done_hint: false,
          }),
      },
    });
    expect(validReply.mode).toBe('model');
    expect(validReply.draft_patches).toHaveLength(1);

    const invalidReply = await runCustomerHearingTurn({
      agenda,
      participant: { name: 'Bob', role: 'decider' },
      utterance: 'Automate monthly billing reconciliation.',
      now: NOW,
      backend: {
        name: 'mock-llm',
        prompt: async () => 'not json at all',
      },
    });
    expect(invalidReply.mode).toBe('guided_fallback');
    expect(invalidReply.draft_patches[0]).toMatchObject({
      entry_id: 'problem_goal',
      choice: 'free_text',
    });

    const erroredReply = await runCustomerHearingTurn({
      agenda,
      participant: { name: 'Bob', role: 'decider' },
      utterance: 'Automate monthly billing reconciliation.',
      now: NOW,
      backend: {
        name: 'mock-llm',
        prompt: async () => {
          throw new Error('upstream timeout');
        },
      },
    });
    expect(erroredReply.mode).toBe('guided_fallback');
  });

  it('escalates pricing/contract/deadline commitment questions without committing', async () => {
    const agenda = sampleAgenda('ja');
    const reply = await runCustomerHearingTurn({
      agenda,
      participant: { name: '田中', role: 'decider' },
      utterance: '正式な見積金額と納期確約を今ここで教えてください',
      now: NOW,
      backend: { name: 'stub', prompt: async () => '' },
    });
    expect(reply.mode).toBe('guided_fallback');
    expect(reply.draft_patches).toEqual([]);
    expect(reply.escalation_note).toContain('正式な見積金額');
    expect(reply.reply_text).toContain('持ち帰');
  });

  for (const locale of ['ja', 'en'] as const) {
    it(`walks through all 6 items of new-project-hearing deterministically in ${locale}`, () => {
      const agenda = sampleAgenda(locale);
      const drafts = new Map<string, HearingDraftSnapshot>();
      const history: HearingConversationTurn[] = [];

      const startTurn = deterministicFallbackTurn({
        agenda,
        participant: { name: 'Ken', role: 'decider' },
        utterance: '__start__',
        history,
        drafts: [...drafts.values()],
        now: NOW,
      });
      expect(startTurn.focus_entry_id).toBe('problem_goal');
      expect(startTurn.done_hint).toBe(false);

      const answersByEntry: Record<string, string> = {
        problem_goal: 'Speed up customer onboarding',
        target_users: 'Customer success team (15 users)',
        expected_deliverables: 'Intake portal + ledger sync',
        delivery_priority: '1',
        constraints_timeline_budget: 'Launch in Q2',
        stakeholders_approval: 'VP of Ops approves final signoff',
      };

      let focus: string | undefined = startTurn.focus_entry_id ?? undefined;
      for (let i = 0; i < agenda.entries.length; i += 1) {
        expect(focus).toBeDefined();
        const turn = deterministicFallbackTurn({
          agenda,
          participant: { name: 'Ken', role: 'decider' },
          utterance: answersByEntry[focus!],
          focus_entry_id: focus,
          history,
          drafts: [...drafts.values()],
          now: NOW,
        });
        expect(turn.draft_patches).toHaveLength(1);
        for (const patch of turn.draft_patches) {
          drafts.set(patch.entry_id, patch);
        }
        focus = turn.focus_entry_id ?? undefined;
        if (i === agenda.entries.length - 1) {
          expect(turn.done_hint).toBe(true);
          expect(turn.focus_entry_id).toBeNull();
        } else {
          expect(turn.done_hint).toBe(false);
        }
      }
      expect(drafts.size).toBe(6);
      expect(drafts.get('delivery_priority')).toEqual({
        entry_id: 'delivery_priority',
        choice: 'option',
        value: 'speed_first',
      });
    });
  }
});
