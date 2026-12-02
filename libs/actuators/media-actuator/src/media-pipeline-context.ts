/**
 * The media pipeline context: the ADF engine's open key → value map. Ops
 * write their results under `export_as` keys and read earlier results back
 * through `from` / `*_from` keys, and the pipeline's initial context is
 * caller input — so slot values stay `unknown` and are read through the
 * typed accessors below.
 */
import type { AdfEngineContext } from '@agent/core/pipeline/adf-engine';
import { isRecord } from '@agent/core/foundation';
import type { PptxDesignProtocol } from '@agent/core/contracts/pptx-protocol';
import type { DocxDesignProtocol } from '@agent/core/contracts/docx-protocol';
import type { PdfRenderProtocol } from '@agent/core/contracts/pdf-protocol';
import type { ArtifactVerificationInput } from '@agent/core/workforce/artifact-verification';

export type MediaPipelineContext = AdfEngineContext;

/** A context slot holding text (a number reads as its decimal text). */
export function ctxString(ctx: MediaPipelineContext, key: string): string | undefined {
  const value = ctx[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** A context slot holding an object, else undefined. */
export function ctxRecord(
  ctx: MediaPipelineContext,
  key: string
): Record<string, unknown> | undefined {
  const value = ctx[key];
  return isRecord(value) ? value : undefined;
}

/** A context slot holding an array, else undefined. */
export function ctxArray(ctx: MediaPipelineContext, key: string): unknown[] | undefined {
  const value = ctx[key];
  return Array.isArray(value) ? value : undefined;
}

/**
 * A context slot the op cannot run without. Throws the diagnostic-format
 * error naming the slot when it is absent or of the wrong shape.
 */
export function requireCtx<T>(
  ctx: MediaPipelineContext,
  key: string,
  guard: (value: unknown) => value is T,
  op: string,
  expected: string
): T {
  const value = ctx[key];
  if (guard(value)) return value;
  throw new Error(
    `${op}: context slot ${key} is ${value === undefined ? 'missing' : 'not usable'} — the op needs ${expected} | next: run the step that writes ${key} first, or pass the matching *_from key | evidence: ctx.${key}=${value === undefined ? 'undefined' : typeof value}`
  );
}

/**
 * A PPTX design read back from the context: an object with a `slides` array
 * (the check ops always made). Deeper fields are read by the engine.
 */
export function isPptxDesignLike(value: unknown): value is PptxDesignProtocol {
  return isRecord(value) && Array.isArray(value.slides);
}

/**
 * A PPTX design object from the context, for consumers that validate the
 * design fields they need themselves (e.g. `inheritPptxTemplate` checks the
 * raw layouts and master). Only the object shape is checked here.
 */
export function isPptxDesignObject(value: unknown): value is PptxDesignProtocol {
  return isRecord(value);
}

const hasStatus = (value: unknown, statuses: readonly string[]) =>
  isRecord(value) && typeof value.status === 'string' && statuses.includes(value.status);

/** A KA-06 artifact verification record with every stage readable. */
export function isArtifactVerificationInput(value: unknown): value is ArtifactVerificationInput {
  if (!isRecord(value)) return false;
  const { job, file, content, visual_review: review, human_approval: approval } = value;
  return (
    hasStatus(job, ['queued', 'running', 'completed', 'failed']) &&
    isRecord(file) &&
    typeof file.exists === 'boolean' &&
    hasStatus(content, ['pending', 'passed', 'failed']) &&
    isRecord(review) &&
    typeof review.status === 'string' &&
    typeof review.error_count === 'number' &&
    hasStatus(approval, ['pending', 'approved', 'rejected'])
  );
}

/** A DOCX design read back from the context: an object with a `body` array. */
export function isDocxDesignLike(value: unknown): value is DocxDesignProtocol {
  return isRecord(value) && Array.isArray(value.body);
}

/**
 * A PDF design read back from the context: an object carrying at least one
 * of the generator inputs (`content`, `aesthetic`, `source`).
 */
export function isPdfRenderLike(value: unknown): value is PdfRenderProtocol {
  return (
    isRecord(value) &&
    (isRecord(value.content) || isRecord(value.aesthetic) || isRecord(value.source))
  );
}
