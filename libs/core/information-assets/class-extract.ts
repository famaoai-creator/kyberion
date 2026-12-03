/**
 * Class-driven extraction: for one Information Class (and its narrower classes),
 * read every inventoried place that has an access route for a time window, and
 * list the places that have none. The class decides the sources, so adding a
 * classified place adds it to the extraction without changing code.
 */
import {
  findInformationClass,
  informationClassDescendants,
  reportText,
  type InformationClassIndex,
} from './information-classes.js';
import type { CaptureWindow, HostedRecord } from './hosted-tool-capture.js';
import type { HostedToolResult } from '../reasoning/reasoning-backend-contracts.js';
import type {
  InformationAccessRoute,
  InformationAssetInventoryEntry,
  InformationAssetLocation,
} from './types.js';

export interface ClassExtractionSource {
  inventory_id: string;
  title: string;
  asset_id?: string;
  classes: string[];
  status: 'captured' | 'failed' | 'no_route';
  items: HostedRecord[];
  content_sha256?: string;
  cost_usd?: number;
  error?: string;
}

export interface ClassExtraction {
  class_id: string;
  class_title: string;
  window: CaptureWindow;
  generated_at: string;
  sources: ClassExtractionSource[];
  connected_locations: string[];
  totals: {
    sources: number;
    captured: number;
    failed: number;
    no_route: number;
    items: number;
    cost_usd: number;
  };
}

export interface ClassExtractionDeps {
  capture: (access: InformationAccessRoute, window: CaptureWindow) => Promise<HostedToolResult>;
  extract: (capture: HostedToolResult, window: CaptureWindow) => HostedRecord[];
  now?: () => Date;
}

export async function extractInformationClassWindow(
  input: {
    inventory: readonly InformationAssetInventoryEntry[];
    locations?: readonly InformationAssetLocation[];
    index: InformationClassIndex;
    classTerm: string;
    window: CaptureWindow;
  },
  deps: ClassExtractionDeps
): Promise<ClassExtraction> {
  const match = findInformationClass(input.index, input.classTerm);
  if (!match) throw new Error(`Information class "${input.classTerm}" is not defined.`);
  if (!(Date.parse(input.window.start) < Date.parse(input.window.end)))
    throw new Error('Extraction window start must be before end.');
  const scope = informationClassDescendants(input.index, match.class_id);
  const sources: ClassExtractionSource[] = [];
  for (const entry of input.inventory) {
    if (!entry.enabled) continue;
    const classes = entry.information_classes.filter((classId) => scope.has(classId));
    if (!classes.length) continue;
    const base = {
      inventory_id: entry.inventory_id,
      title: entry.title,
      ...(entry.asset_ref?.kind === 'asset' ? { asset_id: entry.asset_ref.id } : {}),
      classes,
    };
    if (!entry.access) {
      sources.push({ ...base, status: 'no_route', items: [] });
      continue;
    }
    try {
      // Sequential on purpose: one hosted-tool call at a time keeps cost and rate visible.
      const capture = await deps.capture(entry.access, input.window);
      sources.push({
        ...base,
        status: 'captured',
        items: deps.extract(capture, input.window),
        content_sha256: capture.content_sha256,
        ...(capture.cost_usd !== undefined ? { cost_usd: capture.cost_usd } : {}),
      });
    } catch (error) {
      sources.push({
        ...base,
        status: 'failed',
        items: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const connected = (input.locations ?? [])
    .filter((loc) => loc.information_classes?.some((classId) => scope.has(classId)))
    .map((loc) => loc.location_id);
  const count = (status: ClassExtractionSource['status']) =>
    sources.filter((source) => source.status === status).length;
  return {
    class_id: match.class_id,
    class_title: match.title,
    window: input.window,
    generated_at: (deps.now?.() ?? new Date()).toISOString(),
    sources,
    connected_locations: connected,
    totals: {
      sources: sources.length,
      captured: count('captured'),
      failed: count('failed'),
      no_route: count('no_route'),
      items: sources.reduce((sum, source) => sum + source.items.length, 0),
      cost_usd: Number(sources.reduce((sum, source) => sum + (source.cost_usd ?? 0), 0).toFixed(4)),
    },
  };
}

export function renderClassExtraction(extraction: ClassExtraction): string {
  const lines = [
    `# Extraction — ${reportText(extraction.class_title)} (${extraction.class_id})`,
    '',
    `- window: ${extraction.window.start} → ${extraction.window.end}`,
    `- generated: ${extraction.generated_at}`,
    `- sources ${extraction.totals.sources} (captured ${extraction.totals.captured}, failed ${extraction.totals.failed}, no route ${extraction.totals.no_route}) / items ${extraction.totals.items} / cost $${extraction.totals.cost_usd}`,
    '',
  ];
  for (const source of extraction.sources) {
    lines.push(
      `## ${reportText(source.title)} (${reportText(source.inventory_id)}) — ${source.status}${source.asset_id ? ` / asset ${reportText(source.asset_id)}` : ''}`,
      ''
    );
    if (source.status === 'no_route')
      lines.push('No access route is registered. Read this place by its own procedure.', '');
    if (source.error) lines.push(`Error: ${reportText(source.error)}`, '');
    if (source.status === 'captured') {
      if (!source.items.length) lines.push('No item in the window.', '');
      else {
        lines.push('| at | id | title |', '| --- | --- | --- |');
        for (const item of source.items)
          lines.push(
            `| ${reportText(item.at ?? '—')} | ${reportText(item.id)} | ${reportText(item.title)} |`
          );
        lines.push('');
      }
    }
  }
  if (extraction.connected_locations.length)
    lines.push(
      `Connected locations (collected by their collectors): ${extraction.connected_locations.join(', ')}`,
      ''
    );
  return lines.join('\n');
}
