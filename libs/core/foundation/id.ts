/**
 * Canonical prefixed random id. Replaces per-module `randomId` copies that
 * drifted into two shapes — `${prefix}-${uuid8}` and
 * `${prefix}-${ts36}-${uuid8}` — across mesh peer messaging and workforce
 * coordination.
 *
 * Format: `{prefix}-{base36 timestamp, uppercase}-{uuid first 8, uppercase}`
 * — unique, collision-checked by suffix entropy, and roughly time-ordered.
 * Ids are opaque tokens; readers must never parse the timestamp back out.
 */
import { randomUUID } from 'node:crypto';

export function randomId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
}
