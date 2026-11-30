import { describe, expect, it } from 'vitest';
import { measureDecisionKnowledge } from './decisions.js';

describe('Decision and Approval ontology evaluation', () => {
  it('preserves current, historical and proof-bound facts over the existing ledger', () => {
    expect(measureDecisionKnowledge().totals).toEqual({
      questions: 12,
      exact: 12,
      unchangedWithHiddenFragments: 12,
      positive: 7,
      lexicalPositiveTop1: 6,
      lexicalDocumentsOnNoAnswer: 5,
    });
  });
});
