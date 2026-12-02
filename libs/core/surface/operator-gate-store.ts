/**
 * Cross-surface operator gate ledger (P1 review).
 *
 * Browser BOD pauses already reach Needs-you; desktop / meeting / voice /
 * terminal pauses previously did not. Callers record a GateNotice here so the
 * Concierge shell can project them without yanking the operator.
 */
import * as path from 'node:path';
import { readJsonIfPresent, writeJson } from '../foundation/json.js';
import { OPERATOR_GATE_ROOT_PATH } from '../foundation/runtime-state-roots.js';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeMkdir,
  safeReaddir,
  safeUnlinkSync,
} from '../secure-io.js';
import { createGateNotice, type GateNotice } from './gate-notice.js';

const STORE_ROOT = OPERATOR_GATE_ROOT_PATH;
const KIND = 'operator-gate.v1' as const;

type StoredGate = GateNotice & { kind_marker: typeof KIND; cleared_at?: string };

let rootOverride: string | null = null;

/** Test hook: redirect gate storage under `active/shared/tmp/…`. */
export function overrideOperatorGateRootForTests(root: string | null): void {
  rootOverride = root;
}

function storeDir(): string {
  return assertSafeRepositoryPath(pathResolver.rootResolve(rootOverride ?? STORE_ROOT), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

function gatePath(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._:-]+/g, '_').slice(0, 160);
  return assertSafeRepositoryPath(path.join(storeDir(), `${safe}.json`), {
    rootDir: pathResolver.rootDir(),
    allowMissingLeaf: true,
  });
}

/** Persist an open gate notice for Concierge / doctor projection. */
export function recordOperatorGate(notice: GateNotice): GateNotice {
  const record: StoredGate = { ...notice, kind_marker: KIND };
  safeMkdir(storeDir(), { recursive: true });
  writeJson(gatePath(notice.id), record);
  return notice;
}

/** Mark a gate cleared (or delete). */
export function clearOperatorGate(id: string, clearedAt: Date = new Date()): void {
  const file = gatePath(id);
  const existing = readJsonIfPresent<StoredGate>(file);
  if (!existing) return;
  writeJson(file, { ...existing, cleared_at: clearedAt.toISOString() });
}

/** Open (not cleared) gates, newest first. */
export function listOpenOperatorGates(limit = 50): GateNotice[] {
  const dir = storeDir();
  if (!safeExistsSync(dir)) return [];
  const notices: GateNotice[] = [];
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith('.json')) continue;
    const raw = readJsonIfPresent<StoredGate>(path.join(dir, name));
    if (!raw || raw.kind_marker !== KIND || raw.cleared_at) continue;
    try {
      notices.push(
        createGateNotice({
          id: raw.id,
          kind: raw.kind,
          severity: raw.severity,
          title: raw.title,
          body: raw.body,
          source: raw.source,
          cta: raw.cta,
          created_at: raw.created_at,
          correlation_id: raw.correlation_id,
        })
      );
    } catch {
      // skip malformed
    }
  }
  return notices
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, limit);
}

/** Test helper: wipe the store directory. */
export function resetOperatorGateStoreForTests(): void {
  const dir = storeDir();
  if (!safeExistsSync(dir)) return;
  for (const name of safeReaddir(dir)) {
    if (name.endsWith('.json')) safeUnlinkSync(path.join(dir, name));
  }
}
