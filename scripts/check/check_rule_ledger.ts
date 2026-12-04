/**
 * Rule-ledger gate: every operating rule in AGENTS.md names what enforces it.
 *
 * Each bold-lead-in bullet in the ledger's source sections needs exactly one ledger
 * entry, and every entry needs a rule. A rule's class is derived from its refs, never
 * declared: a CI gate, CI-run test or lint rule makes it `gate`; a shell-policy rule or
 * runtime module makes it `runtime`; no refs make it `advisory`. Refs must resolve, the
 * advisory count may not exceed `budget.max_advisory`, and advisory rules past the
 * review horizon are reported as retirement candidates (a report, not a failure).
 *
 * Validators are pure over a {@link RepoView}. Workflow: knowledge/product/governance/rule-ledger.md.
 */
import { defineCatalog, nowIso, readTextFile } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync } from '@agent/core/secure-io';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

export const RULE_LEDGER = 'knowledge/product/governance/rule-ledger.json';
export const CI_GATES = 'knowledge/product/governance/ci-gates.json';
export const SHELL_POLICY = 'knowledge/product/governance/shell-command-policy.json';
export const ESLINT_CONFIG = 'eslint.config.js';

export type RuleClass = 'gate' | 'runtime' | 'advisory';

export interface RuleLedgerEntry {
  id: string;
  doc: string;
  lead_in: string;
  enforced_by: string[];
  coverage?: 'full' | 'partial';
  advisory_reason?: string;
  last_reviewed: string;
}

export interface RuleLedger {
  budget: { max_advisory: number; review_horizon_days: number };
  sources: Array<{ doc: string; sections: string[] }>;
  rules: RuleLedgerEntry[];
}

export interface RepoView {
  exists(relativePath: string): boolean;
  read(relativePath: string): string;
}

export interface RuleLedgerReport {
  failures: string[];
  totals: Record<RuleClass, number>;
  partial: number;
  /** Share of rules a gate or runtime check enforces at least in part, 0..1. */
  enforcement_ratio: number;
  /** Share of rules enforced in full (not partial), 0..1. */
  full_enforcement_ratio: number;
  retirement_candidates: Array<{ id: string; last_reviewed: string }>;
}

const GATE_REF_KINDS = new Set(['ci-gate', 'test', 'lint']);
const RUNTIME_REF_KINDS = new Set(['shell-policy', 'module']);

function splitRef(ref: string): { kind: string; target: string } {
  const index = ref.indexOf(':');
  return { kind: ref.slice(0, index), target: ref.slice(index + 1) };
}

export function classifyRule(entry: Pick<RuleLedgerEntry, 'enforced_by'>): RuleClass {
  const kinds = entry.enforced_by.map((ref) => splitRef(ref).kind);
  if (kinds.some((kind) => GATE_REF_KINDS.has(kind))) return 'gate';
  if (kinds.some((kind) => RUNTIME_REF_KINDS.has(kind))) return 'runtime';
  return 'advisory';
}

/**
 * Bold lead-ins of the top-level bullets under each `## ` heading that starts with one
 * of `sections`. `- **Verify the checkout.** …`, `* **File I/O**: …` and `1. **X**` all
 * yield the bold text without its trailing `.` or `:`. Fenced code blocks are skipped.
 */
export function collectRuleLeadIns(markdown: string, sections: string[]): string[] {
  const leadIns: string[] = [];
  let inSection = false;
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.startsWith('## ')) {
      inSection = sections.some((prefix) => line.startsWith(prefix));
      continue;
    }
    if (!inSection) continue;
    const match = /^(?:[-*]|\d+\.) \*\*(.+?)\*\*/.exec(line);
    if (match) leadIns.push(match[1].replace(/[.:]\s*$/, '').trim());
  }
  return leadIns;
}

/** True when the ESLint config turns `rule` on (`'rule': 'error'`, `'rule': ['warn', …]`). */
export function lintRuleEnabled(config: string, rule: string): boolean {
  const escaped = rule.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  return new RegExp(`['"]${escaped}['"]\\s*:\\s*\\[?\\s*['"](?:error|warn)['"]`).test(config);
}

function resolveRef(ref: string, view: RepoView, gateIds: Set<string>, shellIds: Set<string>) {
  const { kind, target } = splitRef(ref);
  if (!target) return `ref "${ref}" has no target`;
  switch (kind) {
    case 'ci-gate':
      return gateIds.has(target) ? null : `ci-gate "${target}" is not in ${CI_GATES}`;
    case 'shell-policy':
      return shellIds.has(target)
        ? null
        : `shell-policy rule "${target}" is not in ${SHELL_POLICY}`;
    case 'lint':
      return view.exists(ESLINT_CONFIG) && lintRuleEnabled(view.read(ESLINT_CONFIG), target)
        ? null
        : `lint rule "${target}" is not enabled (error or warn) in ${ESLINT_CONFIG}`;
    case 'test':
      if (!/\.test\.tsx?$/.test(target)) return `test "${target}" is not a *.test.ts file CI runs`;
      return view.exists(target) ? null : `test "${target}" does not exist`;
    case 'module':
      return view.exists(target) ? null : `${kind} "${target}" does not exist`;
    default:
      return `ref "${ref}" has unknown kind "${kind}"`;
  }
}

function daysBetween(from: string, to: string): number {
  return Math.floor((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

export function checkRuleLedger(view: RepoView, today: string): RuleLedgerReport {
  const ledger = JSON.parse(view.read(RULE_LEDGER)) as RuleLedger;
  const gates = JSON.parse(view.read(CI_GATES)) as { gates: Array<{ id: string }> };
  const shell = JSON.parse(view.read(SHELL_POLICY)) as Record<string, unknown>;
  const gateIds = new Set(gates.gates.map((gate) => gate.id));
  // Only deny rules enforce. Allow rules permit, and governed_paths never change the verdict.
  const shellIds = new Set(
    ((shell.denylist as Array<{ id: string }> | undefined) ?? []).map((rule) => rule.id)
  );
  const failures: string[] = [];

  const seenIds = new Set<string>();
  const seenLeadIns = new Set<string>();
  const sourceDocs = new Set(ledger.sources.map((source) => source.doc));
  for (const entry of ledger.rules) {
    if (seenIds.has(entry.id)) failures.push(`rule id "${entry.id}" is declared twice`);
    seenIds.add(entry.id);
    const leadInKey = `${entry.doc}\u0000${entry.lead_in}`;
    if (seenLeadIns.has(leadInKey)) {
      failures.push(`${entry.doc} rule "${entry.lead_in}" has more than one ledger entry`);
    }
    seenLeadIns.add(leadInKey);
    if (!sourceDocs.has(entry.doc)) {
      failures.push(`rule "${entry.id}" names doc "${entry.doc}", which is not in sources`);
    }
  }

  for (const source of ledger.sources) {
    const leadIns = collectRuleLeadIns(view.read(source.doc), source.sections);
    const declared = ledger.rules.filter((entry) => entry.doc === source.doc);
    const declaredLeadIns = new Set(declared.map((entry) => entry.lead_in));
    for (const leadIn of leadIns) {
      if (!declaredLeadIns.has(leadIn)) {
        failures.push(
          `${source.doc} rule "${leadIn}" has no ledger entry — add one to ${RULE_LEDGER} naming what enforces it (or why nothing does)`
        );
      }
    }
    const present = new Set(leadIns);
    for (const entry of declared) {
      if (!present.has(entry.lead_in)) {
        failures.push(
          `ledger entry "${entry.id}" points at "${entry.lead_in}", which is no longer a rule in ${source.doc} — remove or re-point it`
        );
      }
    }
  }

  const totals: Record<RuleClass, number> = { gate: 0, runtime: 0, advisory: 0 };
  let partial = 0;
  const retirement: RuleLedgerReport['retirement_candidates'] = [];
  for (const entry of ledger.rules) {
    for (const ref of entry.enforced_by) {
      const problem = resolveRef(ref, view, gateIds, shellIds);
      if (problem) failures.push(`rule "${entry.id}": ${problem}`);
    }
    const ruleClass = classifyRule(entry);
    totals[ruleClass] += 1;
    if (entry.coverage === 'partial') {
      partial += 1;
      if (ruleClass === 'advisory') {
        failures.push(`rule "${entry.id}" is partial but names nothing that enforces any part`);
      }
    }
    if ((ruleClass === 'advisory' || entry.coverage === 'partial') && !entry.advisory_reason) {
      failures.push(`rule "${entry.id}" needs advisory_reason: say what is not enforced and why`);
    }
    if (
      ruleClass === 'advisory' &&
      daysBetween(entry.last_reviewed, today) > ledger.budget.review_horizon_days
    ) {
      retirement.push({ id: entry.id, last_reviewed: entry.last_reviewed });
    }
  }

  if (totals.advisory > ledger.budget.max_advisory) {
    failures.push(
      `${totals.advisory} advisory-only rules exceed budget.max_advisory (${ledger.budget.max_advisory}). Enforce or retire one, or raise the budget in a reviewed diff.`
    );
  }

  const total = ledger.rules.length;
  return {
    failures,
    totals,
    partial,
    enforcement_ratio: total === 0 ? 1 : (totals.gate + totals.runtime) / total,
    full_enforcement_ratio: total === 0 ? 1 : (totals.gate + totals.runtime - partial) / total,
    retirement_candidates: retirement,
  };
}

export function createCheckoutView(): RepoView {
  const resolve = (relativePath: string) => pathResolver.rootResolve(relativePath);
  return {
    exists: (relativePath) => safeExistsSync(resolve(relativePath)),
    read: (relativePath) => readTextFile(resolve(relativePath)),
  };
}

export function formatRuleLedgerSummary(report: RuleLedgerReport): string {
  const { gate, runtime, advisory } = report.totals;
  const lines = [
    `[check:rule-ledger] ${gate + runtime + advisory} rules: ${gate} gate, ${runtime} runtime, ${advisory} advisory (${report.partial} partially enforced); enforced ${(report.enforcement_ratio * 100).toFixed(0)}%, fully enforced ${(report.full_enforcement_ratio * 100).toFixed(0)}%`,
  ];
  if (report.retirement_candidates.length) {
    lines.push(
      `[check:rule-ledger] retirement candidates (advisory, not reviewed within the horizon): ${report.retirement_candidates
        .map((candidate) => `${candidate.id} (${candidate.last_reviewed})`)
        .join(', ')}`
    );
  }
  return lines.join('\n');
}

export const runCheckRuleLedger = defineScript({
  name: 'check:rule-ledger',
  flags: [],
  run(context) {
    // Schema first, so a malformed entry fails with a message instead of a TypeError.
    defineCatalog<RuleLedger>({
      id: 'rule-ledger',
      path: pathResolver.rootResolve(RULE_LEDGER),
      schema: pathResolver.rootResolve('knowledge/product/schemas/rule-ledger.schema.json'),
    }).load();
    const report = checkRuleLedger(createCheckoutView(), nowIso().slice(0, 10));
    if (report.failures.length) {
      throw new ScriptExitError(
        1,
        ['violations detected:', ...report.failures.map((failure) => `- ${failure}`)].join('\n')
      );
    }
    context.print(formatRuleLedgerSummary(report));
    return report;
  },
});

if (
  isDirectScript(import.meta.url, 'check_rule_ledger.ts') ||
  isDirectScript(import.meta.url, 'check_rule_ledger.js')
)
  void runCheckRuleLedger();
