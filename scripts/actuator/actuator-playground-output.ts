/**
 * Errors that mean the run stopped at a human boundary, not in the op — the
 * step was never tried, but recording it is exactly what an agent needs to
 * assemble an egress ADF it cannot execute yet.
 */
export const APPROVAL_BOUNDARY_ERROR =
  /\[(HUMAN_REQUIRED|EXTERNAL_APPROVAL_REQUIRED|EXTERNAL_ADMISSION_REQUIRED|TRUST_REQUIRED|APPROVAL_HUMAN_PROOF_REQUIRED)\]/;

export function dedupePlaygroundOutput(text: string): string {
  const lines = String(text).split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() !== '' && out.length > 0 && out[out.length - 1] === line) continue;
    out.push(line);
  }
  return out.join('\n');
}

/**
 * The one line a human should read from a failed child run: the approval-boundary
 * diagnostic when present (its `| next:` guidance is the actionable text), else
 * the last "Step failed"/ERROR line, else the first non-empty message line.
 * `result.error` carries this so the ScriptExitError re-print stays short.
 */
export function extractPlaygroundPrimaryError(allText: string): string {
  const lines = String(allText).split('\n');
  const boundary = lines.filter((line) => APPROVAL_BOUNDARY_ERROR.test(line));
  if (boundary.length > 0) return boundary[boundary.length - 1].trim();
  const stepFailed = lines.filter(
    (line) => /Step failed|\[ERROR\]/u.test(line) && line.trim() !== ''
  );
  if (stepFailed.length > 0) return stepFailed[stepFailed.length - 1].trim();
  const firstNonEmpty = lines.find((line) => line.trim() !== '');
  return firstNonEmpty?.trim() ?? '';
}
