import { describe, expect, it } from 'vitest';
import { measureKnowledgeCardSearch } from './card-search.js';

describe('direct concept lookup over scanned cards', () => {
  it('retrieves differently worded evidence without exposing indexed confidential cards', async () => {
    expect(await measureKnowledgeCardSearch()).toMatchObject({
      examples: 4,
      lexicalTop3: 0,
      conceptTop3: 4,
      unchangedWithHiddenCard: 4,
    });
  });
});
