import { describe, expect, it } from 'vitest';
import { aiAuditFailureMessage } from './pipeline-domain-ops.js';

describe('aiAuditFailureMessage', () => {
  it('names the failing cases, their reasons and the report instead of a bare exit code', () => {
    const message = aiAuditFailureMessage({
      exitCode: 1,
      reportPath: 'active/shared/tmp/ai-audit/report.json',
      report: {
        status: 'failed',
        summary: { total_cases: 8, failed_cases: 4 },
        results: [
          {
            file: 'tests_ai/a.md',
            cases: [
              { pass: false, reason: 'scope entry not found:\n libs/core/x.ts' },
              { pass: true, reason: 'ok' },
            ],
          },
          {
            file: 'tests_ai/b.md',
            cases: [
              { pass: false, reason: 'r2' },
              { pass: false, reason: 'r3' },
              { pass: false, reason: 'r4' },
            ],
          },
        ],
      },
    });
    expect(message).toBe(
      'core:run_ai_audit failed (exit=1) 4/8 case(s) failed — tests_ai/a.md: scope entry not found: libs/core/x.ts | tests_ai/b.md: r2 | tests_ai/b.md: r3 (+1 more) | report: active/shared/tmp/ai-audit/report.json'
    );
  });

  it('reports a skipped audit with its reason', () => {
    expect(
      aiAuditFailureMessage({
        exitCode: 2,
        report: { status: 'skipped', skip_reason: 'stub backend' },
      })
    ).toBe('core:run_ai_audit skipped (exit=2) skipped: stub backend');
  });
});
