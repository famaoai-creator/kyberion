import { MissionEvidenceDoc } from '../mission/mission-evidence-doc.js';
import { resolveIdentityContext } from '../authority.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { nowIso } from '../foundation/time.js';
import { pathResolver } from '../path-resolver.js';
import * as path from 'node:path';
import { assertSafeRepositoryPath, safeExistsSync, safeLstat } from '../secure-io.js';
import { clearHumanActuationGate } from '../surface/operator-gate-record.js';

const VOICE_CONSENT_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/voice-consent.schema.json'
);

export interface VoiceConsentRecord {
  consent: 'granted' | 'revoked';
  mission_id: string;
  operator_handle: string;
  scope?: string;
  note?: string;
  tenant_slug?: string;
  granted_at?: string;
  revoked_at?: string;
  expires_at?: string;
  audit_event_id?: string;
}

export interface VoiceConsentValidationOptions {
  missionId: string;
  tenantSlug?: string;
  nowMs?: number;
}

export interface VoiceConsentValidationResult {
  allowed: boolean;
  reason?: string;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Validate the mission-scoped consent record without reading or writing files. */
export function validateVoiceConsentRecord(
  value: unknown,
  options: VoiceConsentValidationOptions
): VoiceConsentValidationResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { allowed: false, reason: 'voice-consent.json is malformed: expected an object' };
  }

  const record = value as Record<string, unknown>;
  if (record.consent !== 'granted') {
    return {
      allowed: false,
      reason: `voice-consent.json present but consent != 'granted' (got '${String(record.consent)}')`,
    };
  }

  const consentMissionId = normalizeOptionalString(record.mission_id);
  const operatorHandle = normalizeOptionalString(record.operator_handle);
  if (!consentMissionId || !operatorHandle) {
    return {
      allowed: false,
      reason: 'voice-consent.json is malformed: mission_id and operator_handle are required',
    };
  }
  if (consentMissionId !== options.missionId) {
    return {
      allowed: false,
      reason: `voice-consent.json mission_id '${consentMissionId}' does not match active mission '${options.missionId}'`,
    };
  }

  const expiresAt = normalizeOptionalString(record.expires_at);
  if (expiresAt) {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) {
      return { allowed: false, reason: `voice-consent.json expires_at is invalid: ${expiresAt}` };
    }
    if (expiresMs <= (options.nowMs ?? Date.now())) {
      return { allowed: false, reason: `voice-consent.json expired at ${expiresAt}` };
    }
  }

  const activeTenant = normalizeOptionalString(options.tenantSlug);
  if (activeTenant) {
    const consentTenant = normalizeOptionalString(record.tenant_slug);
    if (consentTenant !== activeTenant) {
      return {
        allowed: false,
        reason: `voice-consent.json tenant_slug '${consentTenant ?? 'missing'}' does not match active tenant '${activeTenant}'`,
      };
    }
  }

  return { allowed: true };
}

export function isVoiceConsentRecord(doc: unknown): doc is VoiceConsentRecord {
  if (!doc || typeof doc !== 'object') return false;
  const record = doc as Partial<VoiceConsentRecord>;
  return (
    (record.consent === 'granted' || record.consent === 'revoked') &&
    typeof record.mission_id === 'string' &&
    typeof record.operator_handle === 'string' &&
    (record.tenant_slug === undefined || typeof record.tenant_slug === 'string') &&
    (record.expires_at === undefined || typeof record.expires_at === 'string')
  );
}

function consentDoc(missionId: string): MissionEvidenceDoc<VoiceConsentRecord> {
  return new MissionEvidenceDoc<VoiceConsentRecord>({
    mission_id: missionId,
    filename: 'voice-consent.json',
    agent_id: 'voice-consent',
    validate: isVoiceConsentRecord,
    schema: VOICE_CONSENT_SCHEMA_PATH,
    catalog_id: 'voice-consent',
  });
}

/** Load an existing consent artifact through its repository and schema boundary. */
export function loadVoiceConsentAtPath(filePath: string): VoiceConsentRecord {
  const safePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: false });
  if (!safeLstat(safePath).isFile()) {
    throw new Error(`[VOICE_CONSENT] consent record must be a regular file: ${filePath}`);
  }
  try {
    return defineCatalog<VoiceConsentRecord>({
      id: 'voice-consent',
      path: safePath,
      schema: VOICE_CONSENT_SCHEMA_PATH,
    }).load();
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`voice-consent.json is malformed: ${reason}`);
  }
}

export interface MissionVoiceConsentResult extends VoiceConsentValidationResult {
  /**
   * `path_rejected`: the mission id or evidence path failed the repository
   * boundary — callers must not fall back to any other consent source.
   */
  code?: 'no_mission' | 'no_mission_dir' | 'path_rejected' | 'missing' | 'invalid';
}

/**
 * The mission-scoped `voice-consent.json` check shared by every meeting
 * consent gate (coordinator recording/voice, meeting-actuator speak): the
 * mission id and evidence path pass the repository boundary before the
 * record is read through its schema, then the record is validated against
 * the mission and tenant. Fail-closed on every error.
 */
export function evaluateMissionVoiceConsent(input: {
  missionId?: string;
  tenantSlug?: string;
  /** Wording of the missing-mission reason (`recording`, `voice`, `speak`). */
  purpose: string;
  nowMs?: number;
}): MissionVoiceConsentResult {
  const missionId = normalizeOptionalString(input.missionId);
  if (!missionId) {
    return {
      allowed: false,
      code: 'no_mission',
      reason: `${input.purpose} requires mission_id + voice-consent.json in the mission evidence dir`,
    };
  }
  let evidenceDir: string | null;
  try {
    pathResolver.assertMissionIdArgument(missionId);
    evidenceDir = pathResolver.missionEvidenceDir(missionId);
  } catch (err: unknown) {
    return {
      allowed: false,
      code: 'path_rejected',
      reason: `mission evidence path rejected for ${missionId}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!evidenceDir) {
    return {
      allowed: false,
      code: 'no_mission_dir',
      reason: `mission evidence dir not found for ${missionId}`,
    };
  }
  let consentPath: string;
  try {
    consentPath = assertSafeRepositoryPath(path.join(evidenceDir, 'voice-consent.json'), {
      allowMissingLeaf: true,
    });
  } catch (err: unknown) {
    return {
      allowed: false,
      code: 'path_rejected',
      reason: `voice-consent path rejected for ${missionId}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!safeExistsSync(consentPath)) {
    return {
      allowed: false,
      code: 'missing',
      reason: `voice-consent.json missing at ${path.relative(pathResolver.rootDir(), consentPath)}`,
    };
  }
  try {
    const consent = loadVoiceConsentAtPath(consentPath);
    const result = validateVoiceConsentRecord(consent, {
      missionId,
      tenantSlug: input.tenantSlug,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    return result.allowed ? result : { ...result, code: 'invalid' };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      code: 'invalid',
      reason: `failed to parse voice-consent.json: ${reason}`,
    };
  }
}

function clearMeetingConsentGates(missionId: string): void {
  try {
    clearHumanActuationGate(`meeting-consent-voice-${missionId}`);
    clearHumanActuationGate(`meeting-consent-recording-${missionId}`);
  } catch {
    // Advisory ledger only.
  }
}

export function grantVoiceConsent(options: {
  missionId: string;
  operator: string;
  scope?: string;
  note?: string;
  force?: boolean;
  expiresAt?: string;
}): VoiceConsentRecord {
  const doc = consentDoc(options.missionId);
  const existing = doc.read();
  if (existing?.consent === 'granted' && !options.force) {
    throw new Error(
      `voice-consent.json already declares consent=granted for mission ${options.missionId}. Use --force to overwrite.`
    );
  }
  if (options.expiresAt && !Number.isFinite(Date.parse(options.expiresAt))) {
    throw new Error(`expires_at must be an ISO-compatible datetime (got '${options.expiresAt}')`);
  }
  const tenantSlug = resolveIdentityContext().tenantSlug;
  const record: VoiceConsentRecord = {
    consent: 'granted',
    mission_id: options.missionId,
    operator_handle: options.operator,
    granted_at: nowIso(),
    ...(tenantSlug ? { tenant_slug: tenantSlug } : {}),
    ...(options.expiresAt ? { expires_at: options.expiresAt } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.note ? { note: options.note } : {}),
  };
  const { audit_event_id } = doc.write(record, {
    action: 'voice_consent.grant',
    reason: `operator=${options.operator}${options.scope ? ` scope="${options.scope}"` : ''}`,
    metadata: options.scope ? { scope: options.scope } : undefined,
  });
  if (audit_event_id) {
    record.audit_event_id = audit_event_id;
    doc.write(record);
  }
  clearMeetingConsentGates(options.missionId);
  return record;
}

export function revokeVoiceConsent(missionId: string, note?: string): VoiceConsentRecord | null {
  const doc = consentDoc(missionId);
  const existing = doc.read();
  if (!existing || existing.consent === 'revoked') return existing;
  const record: VoiceConsentRecord = {
    ...existing,
    consent: 'revoked',
    revoked_at: nowIso(),
    ...(note ? { note } : {}),
  };
  const { audit_event_id } = doc.write(record, {
    action: 'voice_consent.revoke',
    reason: note,
  });
  if (audit_event_id) {
    record.audit_event_id = audit_event_id;
    doc.write(record);
  }
  return record;
}

export function readVoiceConsent(missionId: string): VoiceConsentRecord | null {
  return consentDoc(missionId).read();
}
