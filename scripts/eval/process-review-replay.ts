import { z } from 'zod';
import { createStandardYargs } from '@agent/core/cli-utils';
import { safeReadFileSnapshot } from '@agent/core/secure-io';
import { parseSafeJsonInput } from '@agent/core/foundation/safe-json';
import {
  compareProcessReviewRevisions,
  planMonthlyCloseReplay,
  replayProcessReview,
} from '@agent/core/workforce';
import { defineScript, isDirectScript, stripSharedScriptFlags } from '../lib/harness.js';

const casesSchema = z
  .array(
    z.strictObject({
      caseId: z.string().trim().min(1),
      predecessorDone: z.boolean(),
      evidence: z.array(z.string().min(1)),
      expectedReady: z.boolean(),
      outcomeReason: z.string().trim().min(1),
    })
  )
  .min(1);

export const runProcessReviewReplay = defineScript({
  name: 'eval:process-review-replay',
  flags: ['json'],
  async run({ argv, print }) {
    const options = createStandardYargs([
      'node',
      'process-review-replay',
      ...stripSharedScriptFlags(argv),
    ])
      .option('cases', { type: 'string', demandOption: true })
      .option('candidate-evidence', { type: 'array', string: true })
      .option('expected-revision', { type: 'string' })
      .conflicts('candidate-evidence', 'expected-revision')
      .parseSync();
    const input = parseSafeJsonInput(
      safeReadFileSnapshot(options.cases, 10 * 1024 * 1024).toString('utf8'),
      options.cases
    );
    const cases = casesSchema.parse(input).map((sample) => ({
      ...sample,
      evidence: new Set(sample.evidence),
    }));
    const current = planMonthlyCloseReplay();
    if (options['candidate-evidence']) {
      const candidate = planMonthlyCloseReplay(options['candidate-evidence']);
      print(await compareProcessReviewRevisions(current, candidate, cases));
      return;
    }
    const report = await replayProcessReview(current, cases);
    if (options['expected-revision'] && options['expected-revision'] !== report.revision) {
      throw new Error('The current catalog gate differs from the expected revision');
    }
    print(report);
  },
});

if (
  isDirectScript(import.meta.url, 'process-review-replay.ts') ||
  isDirectScript(import.meta.url, 'process-review-replay.js')
) {
  void runProcessReviewReplay();
}
