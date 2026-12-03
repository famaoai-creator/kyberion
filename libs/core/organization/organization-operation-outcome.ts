/**
 * Domain outcome of a pipeline-backed organization operation run.
 *
 * A pipeline that finishes every step has *run*; whether the thing it checked
 * is healthy is a separate fact. `baseline-check` completes cleanly while
 * reporting `needs_attention`, so a run recorded only from step status says
 * "succeeded" and the organization never sees the problem.
 *
 * A pipeline declares how to read its own result with a top-level `outcome`
 * block (pipeline-adf.schema.json):
 *
 *   "outcome": {
 *     "from": "baseline_check.status",
 *     "attention": ["needs_attention", "needs_onboarding"],
 *     "failed": ["needs_recovery", "fatal_error"],
 *     "summary_from": "baseline_check.next_step"
 *   }
 *
 * Values outside both lists are `ok`. A declared outcome the run did not
 * produce is `attention` — a silent pipeline must not read as healthy.
 * Pipelines without the block keep the step-status-only behaviour.
 */
import { isRecord } from '../foundation/primitives.js';

export interface PipelineOutcomeDeclaration {
  /** Dotted path into the finished run's context, e.g. `baseline_check.status`. */
  from: string;
  attention?: string[];
  failed?: string[];
  /** Optional dotted context path whose value explains the outcome. */
  summary_from?: string;
}

export type PipelineOutcomeKind = 'ok' | 'attention' | 'failed';

export interface PipelineOutcome {
  kind: PipelineOutcomeKind;
  /** The value read at `from`, or undefined when the run did not produce it. */
  value?: string;
  /** One line for the run record: `<from>=<value>[: <summary>]`. */
  summary: string;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? (value as string[])
    : undefined;
}

/** The pipeline's `outcome` declaration, or undefined when absent or malformed. */
export function readPipelineOutcomeDeclaration(
  pipeline: unknown
): PipelineOutcomeDeclaration | undefined {
  if (!isRecord(pipeline) || !isRecord(pipeline.outcome)) return undefined;
  const { from, attention, failed, summary_from: summaryFrom } = pipeline.outcome;
  if (typeof from !== 'string' || !from.trim()) return undefined;
  return {
    from,
    ...(stringList(attention) ? { attention: stringList(attention) } : {}),
    ...(stringList(failed) ? { failed: stringList(failed) } : {}),
    ...(typeof summaryFrom === 'string' && summaryFrom.trim() ? { summary_from: summaryFrom } : {}),
  };
}

function readContextPath(context: Record<string, unknown>, dotted: string): unknown {
  let current: unknown = context;
  for (const segment of dotted.split('.')) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** Classifies a finished run's context against the pipeline's declaration. */
export function evaluatePipelineOutcome(
  declaration: PipelineOutcomeDeclaration,
  context: Record<string, unknown>
): PipelineOutcome {
  const value = scalar(readContextPath(context, declaration.from));
  if (value === undefined) {
    return {
      kind: 'attention',
      summary: `${declaration.from} was not produced by the run; its outcome is unknown.`,
    };
  }
  const detail = declaration.summary_from
    ? scalar(readContextPath(context, declaration.summary_from))
    : undefined;
  const summary = `${declaration.from}=${value}${detail ? `: ${detail}` : ''}`;
  if (declaration.failed?.includes(value)) return { kind: 'failed', value, summary };
  if (declaration.attention?.includes(value)) return { kind: 'attention', value, summary };
  return { kind: 'ok', value, summary };
}
