import { defineCatalog } from '../foundation/governed-catalog.js';
import { pathResolver } from '../path-resolver.js';
import type { ProjectTrackRecord } from './project-track-registry.js';

interface SdlcGateProfile {
  domain: string;
  gates: Array<{
    gate_id: string;
    phase: string;
    scope: 'project' | 'track';
    purpose?: string;
    required_artifacts?: string[];
    exit_criteria?: string[];
  }>;
}

export interface GateProfileRegistryRecord {
  version: string;
  profiles: Record<string, SdlcGateProfile>;
}

const GATE_PROFILE_REGISTRY_PATH = pathResolver.knowledge(
  'product/governance/gate-profiles/gate-profile-registry.json'
);

const gateProfileRegistryCatalog = defineCatalog<GateProfileRegistryRecord>({
  id: 'gate-profile-registry',
  path: GATE_PROFILE_REGISTRY_PATH,
  schema: pathResolver.knowledge('product/schemas/gate-profile.schema.json'),
});

const LEGACY_GATE_POLICY_LABELS = new Set(['standard', 'strict', 'minimal', 'sales', 'discovery']);

export function selectGateProfile(
  track: Pick<ProjectTrackRecord, 'gate_profile_id' | 'lifecycle_model'>,
  { profiles }: GateProfileRegistryRecord
): SdlcGateProfile | undefined {
  const configured = track.gate_profile_id;
  if (configured && Object.hasOwn(profiles, configured)) return profiles[configured];
  if (configured && !LEGACY_GATE_POLICY_LABELS.has(configured)) return undefined;
  return profiles[track.lifecycle_model === 'incident_response' ? 'incident' : 'sdlc'];
}

export function readGateProfileRegistry(): GateProfileRegistryRecord {
  return gateProfileRegistryCatalog.load();
}

export function assertPhaseGateProfile(track: ProjectTrackRecord): void {
  if (!selectGateProfile(track, readGateProfileRegistry()))
    throw new Error('Phase gate profile is unavailable.');
}
