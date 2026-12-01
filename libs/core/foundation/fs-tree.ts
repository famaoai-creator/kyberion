/**
 * Canonical recursive directory copy via governed IO. The same 8-line
 * implementation was copy-pasted into probe-runner.ts, scripts/backup.ts,
 * and check_plugin_views_e2e.ts. RootDir-bound copies (stance scripts) keep
 * their assertSafeRepositoryPath-wrapped variant — that is a different
 * security contract, not a duplicate.
 */
import * as path from 'node:path';
import { safeCopyFileSync, safeLstat, safeMkdir, safeReaddir } from '../secure-io.js';

export function copyTree(source: string, target: string): void {
  safeMkdir(target, { recursive: true });
  for (const entry of safeReaddir(source)) {
    const from = path.join(source, entry);
    const to = path.join(target, entry);
    const stat = safeLstat(from);
    if (stat.isDirectory()) copyTree(from, to);
    else if (stat.isFile()) safeCopyFileSync(from, to);
  }
}
