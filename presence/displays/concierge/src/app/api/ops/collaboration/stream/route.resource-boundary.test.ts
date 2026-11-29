import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  pathResolver,
  safeAppendFileSync,
  safeMkdir,
  safeRmSync,
  safeSymlinkSync,
  safeWriteFile,
} from '@agent/core';
import { createEventPoller, eventFiles, readEvents } from './helpers.js';

const fixtureRoot = pathResolver.sharedTmp(`collaboration-stream-boundary-${process.pid}`);

function notification(
  seq: number,
  scope: Record<string, string> = { scope_kind: 'system', tier: 'public' }
): string {
  return JSON.stringify({
    type: 'notification',
    ts: '2099-01-01T00:00:00.000Z',
    seq,
    payload: { ...scope, text: `event-${seq}` },
  });
}

function readPublicEvents(afterId: string | null, files: readonly string[]) {
  return readEvents(afterId, undefined, 'all', {}, ['public'], files);
}

afterEach(() => safeRmSync(fixtureRoot, { recursive: true, force: true }));

describe('collaboration stream resource boundary', () => {
  it('does not enumerate symlinked event files or mission partitions', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const target = path.join(fixtureRoot, 'target.jsonl');
    const linkedFile = path.join(fixtureRoot, 'worker-events-2026-09-01.jsonl');
    const missionTarget = path.join(fixtureRoot, 'mission-target');
    const linkedMission = path.join(fixtureRoot, 'mission-linked');
    safeWriteFile(target, '{}\n');
    safeSymlinkSync(target, linkedFile);
    safeMkdir(missionTarget, { recursive: true });
    safeWriteFile(path.join(missionTarget, 'worker-events-2026-09-01.jsonl'), '{}\n');
    safeSymlinkSync(missionTarget, linkedMission);

    const files = eventFiles(fixtureRoot);
    expect(files).toEqual([path.join(missionTarget, 'worker-events-2026-09-01.jsonl')]);
    expect(files).not.toContain(linkedFile);
    expect(files.some((file) => file.startsWith(`${linkedMission}/`))).toBe(false);
  });

  it('fails closed for a repository-external event root', () => {
    expect(eventFiles('/tmp/collaboration-stream-events')).toEqual([]);
  });

  it('keeps zero-based cursor IDs when foundation JSONL skips blank and torn rows', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const eventFile = path.join(fixtureRoot, 'worker-events-2026-09-02.jsonl');
    const first = {
      type: 'notification',
      ts: '2099-01-01T00:00:00.000Z',
      seq: 1,
      payload: { scope_kind: 'system', tier: 'public', text: 'one' },
    };
    const second = { ...first, seq: 2, payload: { ...first.payload, text: 'two' } };
    safeWriteFile(eventFile, `\n${JSON.stringify(first)}\n\nnot-json\n${JSON.stringify(second)}\n`);

    const firstId = `${eventFile}:1`;
    expect(readEvents(null, undefined, 'all', {}, ['public'], [eventFile])).toMatchObject({
      events: [
        expect.objectContaining({ id: firstId }),
        expect.objectContaining({ id: `${eventFile}:4` }),
      ],
      lastSeenId: `${eventFile}:4`,
    });
    expect(readEvents(firstId, undefined, 'all', {}, ['public'], [eventFile]).events).toEqual([
      expect.objectContaining({ id: `${eventFile}:4` }),
    ]);
  });

  it('skips unchanged reads and observes an append after reading the earlier revision', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const file = path.join(fixtureRoot, 'worker-events-2026-09-02.jsonl');
    safeWriteFile(file, `${notification(1)}\n`);
    const read = vi.fn(readPublicEvents).mockImplementationOnce((cursor, files) => {
      const result = readPublicEvents(cursor, files);
      safeAppendFileSync(file, `${notification(2)}\n`);
      return result;
    });
    const poll = createEventPoller(null, read, fixtureRoot);

    expect(poll().map(({ id }) => id)).toEqual([`${file}:0`]);
    expect(poll().map(({ id }) => id)).toEqual([`${file}:1`]);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect(poll()).toEqual([]);
    }
    expect(read).toHaveBeenCalledTimes(2);

    safeAppendFileSync(file, `${notification(3)}\n`);
    expect(poll().map(({ id }) => id)).toEqual([`${file}:2`]);
    expect(poll()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('delivers a torn trailing row when it is completed on a later poll', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const file = path.join(fixtureRoot, 'worker-events-2026-09-02.jsonl');
    const next = notification(2);
    safeWriteFile(file, `${notification(1)}\n${next.slice(0, -1)}`);
    const poll = createEventPoller(null, readPublicEvents, fixtureRoot);

    expect(poll().map(({ id }) => id)).toEqual([`${file}:0`]);
    expect(poll()).toEqual([]);
    safeAppendFileSync(file, `${next.slice(-1)}\n`);
    expect(poll().map(({ id }) => id)).toEqual([`${file}:1`]);
    expect(poll()).toEqual([]);
  });

  it('invalidates stable scans on same-size replacement, rotation, and symlink substitution', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const file = path.join(fixtureRoot, 'worker-events-2026-09-02.jsonl');
    const rotated = path.join(fixtureRoot, 'worker-events-2026-09-03.jsonl');
    const linkedFile = path.join(fixtureRoot, 'worker-events-2026-09-04.jsonl');
    const target = path.join(fixtureRoot, 'target.jsonl');
    safeWriteFile(file, `${notification(1)}\n`);
    const read = vi.fn(readPublicEvents);
    const poll = createEventPoller(null, read, fixtureRoot);

    expect(poll().map(({ id }) => id)).toEqual([`${file}:0`]);
    safeRmSync(file);
    safeWriteFile(file, `${notification(2)}\n`);
    expect(poll()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);

    safeRmSync(file);
    safeWriteFile(rotated, `${notification(3)}\n`);
    safeWriteFile(target, `${notification(4)}\n`);
    safeSymlinkSync(target, linkedFile);
    expect(poll().map(({ id }) => id)).toEqual([`${rotated}:0`]);
    expect(read).toHaveBeenLastCalledWith(`${file}:0`, [rotated]);
  });

  it('keeps tenant, tier, and cursor state independent across simultaneous pollers', () => {
    safeMkdir(fixtureRoot, { recursive: true });
    const file = path.join(fixtureRoot, 'worker-events-2026-09-02.jsonl');
    const tenantEvent = (seq: number, tenantSlug: string, tier: string) =>
      `${notification(seq, { scope_kind: 'tenant', tenant_slug: tenantSlug, tier })}\n`;
    safeWriteFile(
      file,
      tenantEvent(1, 'alpha', 'public') +
        tenantEvent(2, 'alpha', 'confidential') +
        tenantEvent(3, 'bravo', 'confidential')
    );
    const alpha = createEventPoller(
      null,
      (cursor, files) => readEvents(cursor, undefined, ['alpha'], {}, ['public'], files),
      fixtureRoot
    );
    const bravo = createEventPoller(
      null,
      (cursor, files) => readEvents(cursor, undefined, ['bravo'], {}, ['confidential'], files),
      fixtureRoot
    );
    expect(alpha().map(({ id }) => id)).toEqual([`${file}:0`]);
    expect(bravo().map(({ id }) => id)).toEqual([`${file}:2`]);
    expect(alpha()).toEqual([]);
    expect(bravo()).toEqual([]);

    safeAppendFileSync(file, tenantEvent(4, 'bravo', 'confidential'));
    expect(alpha()).toEqual([]);
    expect(bravo().map(({ id }) => id)).toEqual([`${file}:3`]);
  });
});
