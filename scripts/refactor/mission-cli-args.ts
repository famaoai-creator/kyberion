/**
 * scripts/refactor/mission-cli-args.ts
 * CLI argument parsing utilities for the Mission Controller.
 */

import { assertSafeRepositoryPath, safeExistsSync } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import {
  BOOLEAN_FLAGS,
  VALUE_FLAGS,
  type MissionRelationships,
} from '@agent/core/mission/mission-types';
import { suggestClosestStrings } from '@agent/core/pipeline/op-suggestions';
import {
  assertValidMissionIdList,
  normalizeMissionIdList,
  normalizeRelationships,
} from '@agent/core/mission/mission-state';
import { currentProcessArgv } from '../lib/harness.js';
import { parseSafeJsonObjectInput, readSafeJsonFile } from '../lib/json-input.js';

const RELATIONSHIP_TYPES = ['belongs_to', 'supports', 'governs', 'independent'] as const;
const PROJECT_GATE_IMPACTS = ['none', 'informational', 'review_required', 'blocking'] as const;
const TRACK_TYPES = [
  'delivery',
  'release',
  'change',
  'incident',
  'operations',
  'governance',
  'compliance',
  'research',
] as const;

function getAllowedOption<T extends string>(
  flag: string,
  argv: string[],
  allowed: readonly T[]
): T | undefined {
  const value = getOptionValue(flag, argv);
  if (value === undefined) return undefined;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${flag} must be one of: ${allowed.join(', ')}`);
}

export interface MissionStartCreateOptions {
  tier?: 'personal' | 'confidential' | 'public';
  tenantId?: string;
  organizationId?: string;
  /**
   * Tenant slug — multi-tenant isolation key. When set, the resulting
   * mission carries `tenant_slug` and tier-guard / audit-chain enforce
   * cross-tenant isolation.
   */
  tenantSlug?: string;
  missionType?: string;
  visionRef?: string;
  persona?: string;
  relationships?: Partial<MissionRelationships>;
  routingDecision?: string;
}

export function extractMissionControllerPositionalArgs(argv: string[]): string[] {
  // `defineScript` passes argv without the node/script prefixes, while legacy
  // callers pass process.argv. Accept both shapes so the governed router sees
  // the same command and mission id in direct CLI and harness execution.
  const hasProcessPrefixes =
    argv.length >= 2 &&
    (argv[0] === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/u.test(argv[0])) &&
    /\.(?:[cm]?js|ts)$/u.test(argv[1]);
  const rawArgs = hasProcessPrefixes ? argv.slice(2) : argv;
  const positionalArgs: string[] = [];

  // A bare `--` ends option parsing (POSIX convention): args after it are
  // literal positionals even when they begin with '--'.
  let literalMode = false;
  let literalCount = 0;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (literalMode) {
      positionalArgs.push(arg);
      literalCount += 1;
      continue;
    }
    if (arg === '--') {
      literalMode = true;
      continue;
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    positionalArgs.push(arg);
  }

  // A `--flag` the vocabulary does not know would otherwise be consumed as a
  // positional — `--task` then reports "task '--task' not found", hiding the
  // real defect (a mistyped invocation). Name it and suggest the closest flag.
  // Positionals after `--` are literal and exempt from this check.
  const unknownFlag = positionalArgs
    .slice(0, positionalArgs.length - literalCount)
    .find((arg) => arg.startsWith('--'));
  if (unknownFlag) {
    const flagVocabulary = [...BOOLEAN_FLAGS, ...VALUE_FLAGS];
    const [closest] = suggestClosestStrings(unknownFlag, flagVocabulary, 1);
    throw new Error(
      `unknown flag '${unknownFlag}'${closest ? ` — did you mean '${closest}'` : ''}. Run 'pnpm mission --help' for the command list.`
    );
  }

  return positionalArgs;
}

export function getOptionValue(
  flag: string,
  argv: string[] = currentProcessArgv()
): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return undefined;
  return value;
}

export function parseCsvOption(
  flag: string,
  argv: string[] = currentProcessArgv()
): string[] | undefined {
  const raw = getOptionValue(flag, argv);
  if (!raw) return undefined;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function extractProjectRelationshipOptionsFromArgv(
  argv: string[]
): Partial<MissionRelationships> {
  const projectId = getOptionValue('--project-id', argv);
  const projectPath = getOptionValue('--project-path', argv);
  const relationshipType = getAllowedOption('--project-relationship', argv, RELATIONSHIP_TYPES);
  const affectedArtifacts = parseCsvOption('--affected-artifacts', argv);
  const traceabilityRefs = parseCsvOption('--traceability-refs', argv);
  const gateImpact = getAllowedOption('--gate-impact', argv, PROJECT_GATE_IMPACTS);
  const note = getOptionValue('--project-note', argv);

  const hasProjectOptions = Boolean(
    projectId ||
    projectPath ||
    relationshipType ||
    affectedArtifacts?.length ||
    traceabilityRefs?.length ||
    gateImpact ||
    note
  );

  if (!hasProjectOptions) {
    return {};
  }

  return {
    project: {
      relationship_type: relationshipType || 'independent',
      project_id: projectId,
      project_path: projectPath,
      affected_artifacts: affectedArtifacts || [],
      gate_impact: gateImpact || 'none',
      traceability_refs: traceabilityRefs || [],
      note,
    },
  };
}

export function extractTrackRelationshipOptionsFromArgv(
  argv: string[]
): Partial<MissionRelationships> {
  const trackId = getOptionValue('--track-id', argv);
  const trackName = getOptionValue('--track-name', argv);
  const trackType = getAllowedOption('--track-type', argv, TRACK_TYPES);
  const lifecycleModel = getOptionValue('--lifecycle-model', argv);
  const relationshipType = getAllowedOption('--track-relationship', argv, RELATIONSHIP_TYPES);
  const traceabilityRefs = parseCsvOption('--track-traceability-refs', argv);
  const note = getOptionValue('--track-note', argv);

  const hasTrackOptions = Boolean(
    trackId ||
    trackName ||
    trackType ||
    lifecycleModel ||
    relationshipType ||
    traceabilityRefs?.length ||
    note
  );

  if (!hasTrackOptions) {
    return {};
  }

  return {
    track: {
      relationship_type: relationshipType || 'belongs_to',
      track_id: trackId,
      track_name: trackName,
      track_type: trackType,
      lifecycle_model: lifecycleModel,
      traceability_refs: traceabilityRefs || [],
      note,
    },
  };
}

/** Later sources win per key, except mission id lists, which are unioned. */
function mergeRelationshipSources(
  sources: Array<Partial<MissionRelationships>>
): Partial<MissionRelationships> {
  const merged: Partial<MissionRelationships> = Object.assign({}, ...sources);
  for (const key of ['prerequisites', 'successors', 'blockers'] as const) {
    const ids = normalizeMissionIdList(sources.flatMap((source) => source[key] || []));
    if (ids.length > 0) merged[key] = ids;
  }
  return merged;
}

/** `--prerequisites MSN-A,MSN-B` → `relationships.prerequisites` (ids normalized). */
export function extractPrerequisitesOptionFromArgv(argv: string[]): Partial<MissionRelationships> {
  const prerequisites = assertValidMissionIdList(
    normalizeMissionIdList(getOptionValue('--prerequisites', argv)),
    '--prerequisites'
  );
  return prerequisites.length > 0 ? { prerequisites } : {};
}

export function extractProjectRelationshipOptions(): Partial<MissionRelationships> {
  return extractProjectRelationshipOptionsFromArgv(currentProcessArgv());
}

export function extractJsonRelationshipsOption(
  argv: string[] = currentProcessArgv()
): Partial<MissionRelationships> {
  const raw =
    getOptionValue('--relationships-json', argv) || getOptionValue('--relationships', argv);
  if (!raw) return {};
  return normalizeRelationships(parseSafeJsonObjectInput(raw, '--relationships-json') || {});
}

export function extractFileRelationshipsOption(
  argv: string[] = currentProcessArgv()
): Partial<MissionRelationships> {
  const filePath = getOptionValue('--relationships-file', argv);
  if (!filePath) return {};
  const safeFilePath = assertSafeRepositoryPath(pathResolver.rootResolve(filePath), {
    allowMissingLeaf: true,
  });
  if (!safeExistsSync(safeFilePath)) {
    throw new Error(`Relationships file not found: ${filePath}`);
  }
  const parsed = readSafeJsonFile<Record<string, unknown>>(safeFilePath, 'Relationships file');
  return normalizeRelationships(parsed);
}

export function extractMissionStartCreateOptionsFromArgv(
  argv: string[] = currentProcessArgv()
): MissionStartCreateOptions {
  for (const flag of [
    '--tier',
    '--tenant-slug',
    '--tenant',
    '--tenant-id',
    '--organization-id',
    '--org',
    '--project-id',
    '--track-id',
  ]) {
    if (argv.includes(flag) && !getOptionValue(flag, argv)?.trim()) {
      throw new Error(`${flag} requires a value.`);
    }
  }
  const tenantSlug = getOptionValue('--tenant-slug', argv);
  const organizationId = getOptionValue('--organization-id', argv);
  const organizationAlias = getOptionValue('--org', argv);
  if (organizationId && organizationAlias && organizationId !== organizationAlias) {
    throw new Error('--organization-id and --org must select the same organization.');
  }
  return {
    tier: getAllowedOption('--tier', argv, ['personal', 'confidential', 'public']),
    tenantId: getOptionValue('--tenant-id', argv) || getOptionValue('--tenant', argv),
    organizationId: organizationId || organizationAlias,
    ...(tenantSlug ? { tenantSlug } : {}),
    missionType: getOptionValue('--mission-type', argv),
    visionRef: getOptionValue('--vision-ref', argv) || getOptionValue('--vision', argv),
    persona: getOptionValue('--org-role', argv) ?? getOptionValue('--persona', argv),
    routingDecision: getOptionValue('--routing-decision', argv),
    relationships: mergeRelationshipSources([
      extractJsonRelationshipsOption(argv),
      extractFileRelationshipsOption(argv),
      extractProjectRelationshipOptionsFromArgv(argv),
      extractTrackRelationshipOptionsFromArgv(argv),
      extractPrerequisitesOptionFromArgv(argv),
    ]),
  };
}
