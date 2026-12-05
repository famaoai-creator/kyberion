import { describe, expect, it } from 'vitest';
import {
  CI_GATES,
  ESLINT_CONFIG,
  RULE_LEDGER,
  SHELL_POLICY,
  checkRuleLedger,
  classifyRule,
  collectRuleLeadIns,
  createCheckoutView,
  type RepoView,
  type RuleLedgerEntry,
} from './check_rule_ledger.js';

const AGENTS = [
  '# Guide',
  '## 1. Invariants — never violate',
  '- **File I/O**: only via secure-io.',
  '  - **Nested**: not a rule.',
  '## 2. Defaults — do unless',
  '- **Verify the checkout.** Record HEAD.',
  '```md',
  '## 3. Fenced heading does not end the section',
  '- **Fenced**: not a rule.',
  '```',
  '* **Star bullet**: a rule.',
  '- plain bullet without a lead-in',
  '## 3. Lifecycle',
  '- **Not a rule**: outside the sections.',
].join('\n');

function entry(overrides: Partial<RuleLedgerEntry>): RuleLedgerEntry {
  return {
    id: 'file-io',
    doc: 'AGENTS.md',
    lead_in: 'File I/O',
    enforced_by: ['ci-gate:registration-tests'],
    last_reviewed: '2026-12-01',
    ...overrides,
  };
}

function view(rules: RuleLedgerEntry[], maxAdvisory = 5): RepoView {
  const files: Record<string, string> = {
    'AGENTS.md': AGENTS,
    'tests/io.test.ts': '',
    [ESLINT_CONFIG]: "rules: { 'no-console': 'error', 'no-debugger': 'off' }",
    [CI_GATES]: JSON.stringify({ gates: [{ id: 'registration-tests' }] }),
    [SHELL_POLICY]: JSON.stringify({
      allowlist: [],
      denylist: [{ id: 'document-hand-extraction' }],
      governed_paths: [{ id: 'pr-create-direct' }],
    }),
    [RULE_LEDGER]: JSON.stringify({
      budget: { max_advisory: maxAdvisory, review_horizon_days: 30 },
      sources: [{ doc: 'AGENTS.md', sections: ['## 1. Invariants', '## 2. Defaults'] }],
      rules,
    }),
  };
  return {
    exists: (relativePath) => relativePath in files,
    read: (relativePath) => {
      if (!(relativePath in files)) throw new Error(`missing ${relativePath}`);
      return files[relativePath];
    },
  };
}

const star = entry({
  id: 'star',
  lead_in: 'Star bullet',
  enforced_by: ['lint:no-console'],
});

const verify = entry({
  id: 'verify-checkout',
  lead_in: 'Verify the checkout',
  enforced_by: [],
  advisory_reason: 'agent habit',
});

describe('rule ledger', () => {
  it('collects top-level bold lead-ins only inside the source sections', () => {
    expect(collectRuleLeadIns(AGENTS, ['## 1. Invariants', '## 2. Defaults'])).toEqual([
      'File I/O',
      'Verify the checkout',
      'Star bullet',
    ]);
  });

  it('derives the class from the strongest ref kind', () => {
    expect(classifyRule({ enforced_by: ['module:x.ts', 'test:y.test.ts'] })).toBe('gate');
    expect(classifyRule({ enforced_by: ['shell-policy:z'] })).toBe('runtime');
    expect(classifyRule({ enforced_by: [] })).toBe('advisory');
  });

  it('passes a complete ledger and reports the enforcement ratio', () => {
    const report = checkRuleLedger(
      view([entry({ coverage: 'partial', advisory_reason: 'part' }), star, verify]),
      '2026-12-05'
    );
    expect(report.failures).toEqual([]);
    expect(report.totals).toEqual({ gate: 2, runtime: 0, advisory: 1 });
    expect(report.enforcement_ratio).toBeCloseTo(2 / 3);
    expect(report.full_enforcement_ratio).toBeCloseTo(1 / 3);
  });

  it('fails on a rule with no entry and on an entry whose rule is gone', () => {
    const report = checkRuleLedger(
      view([entry({}), star, entry({ id: 'gone', lead_in: 'Removed rule' })]),
      '2026-12-05'
    );
    expect(report.failures).toEqual([
      expect.stringContaining('"Verify the checkout" has no ledger entry'),
      expect.stringContaining('ledger entry "gone" points at "Removed rule"'),
    ]);
  });

  it('fails on refs that do not resolve', () => {
    const report = checkRuleLedger(
      view([
        entry({
          enforced_by: [
            'ci-gate:no-such-gate',
            'test:tests/missing.test.ts',
            'shell-policy:no-such-rule',
            'lint:no-such-rule',
            'module:',
            'shell-policy:pr-create-direct',
            'lint:no-debugger',
            'test:tests/io.ts',
          ],
        }),
        star,
        verify,
      ]),
      '2026-12-05'
    );
    expect(report.failures).toHaveLength(8);
  });

  it('accepts every ref kind that resolves', () => {
    const report = checkRuleLedger(
      view([
        entry({
          enforced_by: [
            'ci-gate:registration-tests',
            'test:tests/io.test.ts',
            'shell-policy:document-hand-extraction',
            'lint:no-console',
            'module:tests/io.test.ts',
          ],
        }),
        star,
        verify,
      ]),
      '2026-12-05'
    );
    expect(report.failures).toEqual([]);
  });

  it('requires a reason for advisory and partial rules', () => {
    const report = checkRuleLedger(
      view([
        entry({ coverage: 'partial' }),
        star,
        entry({ id: 'v', lead_in: 'Verify the checkout', enforced_by: [] }),
      ]),
      '2026-12-05'
    );
    expect(report.failures).toEqual([
      expect.stringContaining('rule "file-io" needs advisory_reason'),
      expect.stringContaining('rule "v" needs advisory_reason'),
    ]);
  });

  it('holds the advisory count to the budget', () => {
    const report = checkRuleLedger(view([entry({}), star, verify], 0), '2026-12-05');
    expect(report.failures).toEqual([
      expect.stringContaining('1 advisory-only rules exceed budget.max_advisory (0)'),
    ]);
  });

  it('lists advisory rules past the review horizon as retirement candidates without failing', () => {
    const report = checkRuleLedger(view([entry({}), star, verify]), '2027-02-01');
    expect(report.failures).toEqual([]);
    expect(report.retirement_candidates).toEqual([
      { id: 'verify-checkout', last_reviewed: '2026-12-01' },
    ]);
  });

  it('fails on duplicate lead-ins and on docs outside the sources', () => {
    const report = checkRuleLedger(
      view([
        entry({}),
        entry({ id: 'file-io-again' }),
        star,
        verify,
        entry({ id: 'elsewhere', doc: 'OTHER.md' }),
      ]),
      '2026-12-05'
    );
    expect(report.failures).toEqual([
      expect.stringContaining('"File I/O" has more than one ledger entry'),
      expect.stringContaining('rule "elsewhere" names doc "OTHER.md"'),
    ]);
  });

  it('holds for the real checkout', () => {
    const report = checkRuleLedger(createCheckoutView(), '2026-12-05');
    expect(report.failures).toEqual([]);
  });
});
