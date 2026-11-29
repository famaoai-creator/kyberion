import path from 'node:path';
import { readJsonLines } from '@agent/core/foundation';
import { assertSafeRepositoryPath, safeLstat, safeReaddir } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import {
  eventScopeMatches,
  parseEventScopeFromRecord,
  type EventScopeFilter,
} from '@agent/core/event-scope';
import { redactCollaborationMetadata } from '@agent/core/agent/agent-collaboration-events';
import {
  workerEventEnvelopeSchema,
  type WorkerEventEnvelope,
} from '@agent/core/workforce/worker-event-stream';
import type { OsKnowledgeTier } from '@agent/core/cloudflare-os-control-plane';
import { listMissionsInSearchDirs, loadState } from '@agent/core/mission/mission-state';
import {
  collaborationEventVisibleToTier,
  normalizeWorkerEvent,
  type CollaborationStreamEvent,
} from '../../../../../lib/ops/collaboration-stream';

const EVENT_FILE_NAME = /^worker-events-\d{4}-\d{2}-\d{2}\.jsonl$/;

function scanEventFiles(rootPath: string): { files: string[]; version?: string } {
  const revisions = new Map<string, number[]>();
  let complete = true;
  const recordFile = (file: string, stat: ReturnType<typeof safeLstat>) => {
    revisions.set(file, [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  };
  const inspect = (file: string) => {
    const safeFile = assertSafeRepositoryPath(file, { allowMissingLeaf: true });
    return { safeFile, stat: safeLstat(safeFile) };
  };

  try {
    const { safeFile: root, stat: rootStat } = inspect(rootPath);
    if (!rootStat.isDirectory()) return { files: [] };
    for (const entry of safeReaddir(root)) {
      try {
        const { safeFile: entryPath, stat } = inspect(path.join(root, entry));
        if (stat.isFile() && EVENT_FILE_NAME.test(entry)) recordFile(entryPath, stat);
        if (!stat.isDirectory()) continue;
        for (const name of safeReaddir(entryPath)) {
          if (!EVENT_FILE_NAME.test(name)) continue;
          try {
            const { safeFile, stat: fileStat } = inspect(path.join(entryPath, name));
            if (fileStat.isFile()) recordFile(safeFile, fileStat);
          } catch {
            complete = false;
          }
        }
      } catch {
        complete = false;
      }
    }
  } catch {
    return { files: [] };
  }

  const files = [...revisions.keys()].sort();
  const version = complete
    ? JSON.stringify(files.map((file) => [file, revisions.get(file)]))
    : undefined;
  return { files, version };
}

export function eventFiles(rootPath = pathResolver.shared('logs/worker-events')): string[] {
  return scanEventFiles(rootPath).files;
}

/** Keep the scan cursor and file revisions local to a single viewer connection. */
export function createEventPoller(
  cursor: string | null,
  read: (afterId: string | null, files: readonly string[]) => ReturnType<typeof readEvents>,
  rootPath = pathResolver.shared('logs/worker-events')
): () => CollaborationStreamEvent[] {
  let lastReadVersion: string | undefined;
  return () => {
    const before = scanEventFiles(rootPath);
    if (before.version !== undefined && before.version === lastReadVersion) return [];

    lastReadVersion = undefined;
    const result = read(cursor, before.files);
    if (result.lastSeenId) cursor = result.lastSeenId;
    // Verify this pre-read revision against the next poll's fresh scan.
    // Recording a post-read revision could hide an append the read missed.
    lastReadVersion = before.version;
    return result.events;
  };
}

export function readEvents(
  afterId: string | null,
  missionId?: string,
  tenantSlugs: string[] | 'all' = 'all',
  scopeFilter: Omit<EventScopeFilter, 'tenant_slug' | 'tenant_slugs'> = {},
  tierAccess: readonly OsKnowledgeTier[] = ['public', 'confidential'],
  files: readonly string[] = eventFiles()
): { events: CollaborationStreamEvent[]; lastSeenId?: string } {
  const events: CollaborationStreamEvent[] = [];
  let lastSeenId: string | undefined;
  let foundCursor = !afterId;
  for (const file of files) {
    let malformedCursorLine: number | undefined;
    const entries = readJsonLines<{ id: string; lineNumber: number; value: unknown }>(file, {
      map: (value, lineNumber) => ({
        id: `${file}:${lineNumber - 1}`,
        lineNumber,
        value,
      }),
      onMalformed: (_error, lineNumber) => {
        // Accept old cursors on torn rows, but keep new scan cursors off them:
        // a subsequent append can complete the row without changing its ID.
        if (!foundCursor && `${file}:${lineNumber - 1}` === afterId) {
          malformedCursorLine = lineNumber;
        }
      },
    });
    for (const { id, lineNumber, value } of entries) {
      if (!foundCursor) {
        if (malformedCursorLine !== undefined && lineNumber > malformedCursorLine) {
          foundCursor = true;
        } else {
          if (id === afterId) foundCursor = true;
          continue;
        }
      }
      lastSeenId = id;
      try {
        const event = workerEventEnvelopeSchema.parse(value) as WorkerEventEnvelope;
        if (missionId && event.source?.mission_id !== missionId) continue;
        const normalized = normalizeWorkerEvent(event, id);
        const scopeResult = parseEventScopeFromRecord(normalized.payload);
        const normalizedScope = scopeResult.scope;
        if (scopeResult.invalid) continue;
        const eventScope = missionEventScope(normalized.mission_id);
        // Worker-event envelopes historically carried mission identity in
        // source but not the full scope in payload. Resolve that legacy form
        // from authoritative mission state; unknown tier is never exposed.
        if (!collaborationEventVisibleToTier(normalized.payload, eventScope?.tier, tierAccess))
          continue;
        if (tenantSlugs !== 'all') {
          const eventTenant =
            eventScope?.tenantSlug ||
            normalizedScope?.tenant_slug ||
            (typeof normalized.payload.tenant_slug === 'string'
              ? normalized.payload.tenant_slug
              : undefined);
          if (!eventTenant || !tenantSlugs.includes(eventTenant)) continue;
        }
        if (Object.keys(scopeFilter).length > 0 && !normalizedScope) continue;
        if (
          Object.keys(scopeFilter).length > 0 &&
          !eventScopeMatches(normalizedScope, {
            ...(tenantSlugs !== 'all' ? { tenant_slugs: tenantSlugs } : {}),
            ...scopeFilter,
          })
        )
          continue;
        events.push({
          ...normalized,
          payload: redactCollaborationMetadata(normalized.payload),
        });
      } catch {
        // Torn JSONL records are skipped; the next poll/reconnect can replay a
        // valid subsequent record without poisoning the stream.
      }
    }
    if (malformedCursorLine !== undefined) foundCursor = true;
  }
  // A browser can reconnect with a cursor from a rotated log file. In that
  // case replay the bounded tail instead of silently waiting forever for a
  // cursor that can no longer be found.
  if (afterId && !foundCursor)
    return readEvents(null, missionId, tenantSlugs, scopeFilter, tierAccess, files);
  return { events: events.slice(-60), lastSeenId };
}

function missionEventScope(
  missionId: string | undefined
): { tier: OsKnowledgeTier; tenantSlug?: string } | undefined {
  const normalized = String(missionId || '')
    .trim()
    .toUpperCase();
  if (!normalized) return undefined;
  try {
    const matches = listMissionsInSearchDirs().filter((entry) => entry.missionId === normalized);
    if (matches.length !== 1) return undefined;
    const missionPath = matches[0].missionPath;
    const state = loadState(normalized, { directories: [path.dirname(missionPath)] });
    const tier = state?.tier;
    if (tier !== 'personal' && tier !== 'confidential' && tier !== 'public') return undefined;
    const tenantSlug =
      typeof state?.tenant_slug === 'string'
        ? state.tenant_slug
        : typeof state?.tenant_id === 'string'
          ? state.tenant_id
          : undefined;
    return { tier, ...(tenantSlug ? { tenantSlug } : {}) };
  } catch {
    return undefined;
  }
}
