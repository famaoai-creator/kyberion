import { safeExistsSync, safeReaddir } from '@agent/core/secure-io';
import { readJsonIfPresent } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import * as path from 'node:path';

export interface PlaygroundCommandMatch {
  command: string;
  run: string;
  description?: string;
}

export interface PlaygroundPipelineMatch {
  pipeline: string;
  run: string;
  source: 'pipelines' | 'templates';
  description?: string;
}

/**
 * `--list --search` routes across surfaces: matching `pnpm kyberion` commands
 * from the cli-commands registry (descriptions resolved from the English
 * vocabulary) so the caller can tell a command answer from an op answer.
 */
export function searchKyberionCommands(term: string): PlaygroundCommandMatch[] {
  const registry = readJsonIfPresent<{ commands?: Array<Record<string, unknown>> }>(
    pathResolver.rootResolve('knowledge/product/governance/cli-commands.json')
  );
  const vocabulary = readJsonIfPresent<{ domains?: { cli?: Record<string, { en?: string }> } }>(
    pathResolver.rootResolve('knowledge/product/orchestration/user-facing-vocabulary.json')
  );
  const needle = term.toLowerCase();
  const describe = (key: unknown): string | undefined =>
    typeof key === 'string' ? vocabulary?.domains?.cli?.[key]?.en : undefined;
  return (registry?.commands ?? [])
    .filter((entry) => {
      const description = describe(entry.description);
      const haystack = [entry.id, entry.command, entry.noun, entry.verb, entry.group, description]
        .filter((value): value is string => typeof value === 'string')
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    })
    .map((entry) => {
      const description = describe(entry.description);
      const command = String(entry.command ?? '').trim() || String(entry.noun ?? '');
      return {
        command,
        run: `pnpm kyberion ${command}`.trim(),
        ...(description ? { description } : {}),
      };
    });
}

/**
 * Matching pipelines: system pipelines in `pipelines/` (runnable via
 * `pnpm pipeline --input`) and parameterized templates in
 * `knowledge/product/pipeline-templates/` (instantiate before running — the
 * hint points at the README, not a dead run command).
 */
export function searchPipelines(term: string): PlaygroundPipelineMatch[] {
  const needle = term.toLowerCase();
  const matches: PlaygroundPipelineMatch[] = [];
  const scan = (
    dir: string,
    source: PlaygroundPipelineMatch['source'],
    runFor: (fileName: string, name: string) => string
  ) => {
    if (!safeExistsSync(dir)) return;
    for (const entry of safeReaddir(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const parsed = readJsonIfPresent<Record<string, unknown>>(path.join(dir, entry));
      const name = String(parsed?.pipeline_id ?? parsed?.name ?? entry.replace(/\.json$/u, ''));
      const description = typeof parsed?.description === 'string' ? parsed.description : undefined;
      const haystack = `${name} ${description ?? ''}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
      matches.push({
        pipeline: name,
        run: runFor(entry, name),
        source,
        ...(description ? { description } : {}),
      });
    }
  };
  scan(
    pathResolver.rootResolve('pipelines'),
    'pipelines',
    (file) => `pnpm pipeline --input pipelines/${file}`
  );
  scan(
    pathResolver.rootResolve('knowledge/product/pipeline-templates'),
    'templates',
    () => 'instantiate a template first — see knowledge/product/pipeline-templates/README.md'
  );
  return matches;
}
