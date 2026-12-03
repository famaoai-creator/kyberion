import { describe, expect, it } from 'vitest';
import {
  evaluatePipelineOutcome,
  readPipelineOutcomeDeclaration,
} from './organization-operation-outcome.js';

const declaration = {
  from: 'report.status',
  attention: ['warn'],
  failed: ['broken'],
  summary_from: 'report.why',
};

describe('pipeline operation outcome', () => {
  it('reads a declaration and ignores malformed ones', () => {
    expect(readPipelineOutcomeDeclaration({ outcome: declaration })).toEqual(declaration);
    expect(readPipelineOutcomeDeclaration({ steps: [] })).toBeUndefined();
    expect(readPipelineOutcomeDeclaration({ outcome: { attention: ['x'] } })).toBeUndefined();
    expect(readPipelineOutcomeDeclaration({ outcome: { from: 'a', failed: 'x' } })).toEqual({
      from: 'a',
    });
  });

  it('classifies the produced value', () => {
    const run = (status: unknown) =>
      evaluatePipelineOutcome(declaration, { report: { status, why: 'disk full' } });
    expect(run('ok')).toEqual({ kind: 'ok', value: 'ok', summary: 'report.status=ok: disk full' });
    expect(run('warn').kind).toBe('attention');
    expect(run('broken').kind).toBe('failed');
  });

  it('treats a declared value the run did not produce as attention', () => {
    expect(evaluatePipelineOutcome(declaration, {})).toMatchObject({ kind: 'attention' });
    expect(evaluatePipelineOutcome(declaration, { report: { status: { nested: 1 } } }).kind).toBe(
      'attention'
    );
  });
});
