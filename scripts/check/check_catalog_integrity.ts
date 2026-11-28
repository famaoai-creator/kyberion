import * as path from 'node:path';
import { extractPlaceholderNames } from '@agent/core/foundation/message-format';
import { loadActuatorManifestCatalog } from '@agent/core/actuator-manifest-index';
import { resolveVocabularyEntry } from '@agent/core/knowledge/vocabulary-catalog';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeLstat, safeReaddir, safeStat } from '@agent/core/secure-io';
import { compileSchema, readTextFile } from '@agent/core/foundation';
import { getAllFiles } from '@agent/core/fs-utils';
import { generateIndex } from '../generate/generate_knowledge_index.js';
import {
  expectedKyberionThemeEntries,
  extractKyberionTokenBlock,
  normalizeDesignTokenLineEndings,
  extractKyberionUiTokenBlock,
  concatKyberionUiStylesheetSources,
  KB_UI_STYLESHEET_SOURCE,
  renderKyberionUiStylesheet,
  renderKyberionUiTokenBlock,
  readKyberionDesignTokens,
  renderKyberionDesignTokenBlock,
  renderKyberionTailwindColorsBlock,
} from '../design-token-utils.js';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import { readSafeJsonFile } from '../lib/json-input.js';

type CatalogCheck = {
  id: string;
  schemaPath: string;
  dataPath: string;
  /** RSP-11+ split directory (canonical). When set, per-item files are merged for validation. */
  dataDir?: string;
  /** Item array key merged from the directory (e.g. 'backends'). */
  arrayKey?: string;
  /** Item id key checked against the file name (e.g. 'backend_id'). */
  idKey?: string;
};

type GovernanceCatalogContracts = {
  version: number;
  catalogs: Record<string, string[]>;
};

type GovernanceCatalogMetadata = {
  fileName: string;
  documentationOnly: boolean;
  schemaRef?: string;
};

const GENERIC_GOVERNANCE_SCHEMA_REF = '../schemas/governance-catalog.schema.json';

export function readCatalogTextFile(filePath: string, label = filePath): string {
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  return readTextFile(filePath);
}

const CHECKS: CatalogCheck[] = [
  {
    id: 'project-standards',
    schemaPath: 'knowledge/product/schemas/project-standards.schema.json',
    dataPath: 'knowledge/public/common/project_standards.json',
  },
  {
    id: 'service-endpoints',
    schemaPath: 'knowledge/product/schemas/service-endpoints.schema.json',
    dataPath: 'knowledge/product/orchestration/service-endpoints.json',
  },
  {
    id: 'browser-passkey-providers',
    schemaPath: 'knowledge/product/schemas/browser-passkey-providers.schema.json',
    dataPath: 'knowledge/product/orchestration/browser-passkey-providers.json',
  },
  {
    id: 'browser-execution-presets',
    schemaPath: 'knowledge/product/schemas/browser-execution-presets.schema.json',
    dataPath: 'knowledge/product/orchestration/browser-execution-presets.json',
  },
  {
    id: 'android-ui-defaults',
    schemaPath: 'knowledge/product/schemas/android-ui-defaults.schema.json',
    dataPath: 'knowledge/product/orchestration/android-ui-defaults.json',
  },
  {
    id: 'actuator-request-archetypes',
    schemaPath: 'knowledge/product/schemas/actuator-request-archetypes.schema.json',
    dataPath: 'knowledge/product/orchestration/actuator-request-archetypes.json',
  },
  {
    id: 'mobile-app-profile-index',
    schemaPath: 'knowledge/product/schemas/mobile-app-profile-index.schema.json',
    dataPath: 'knowledge/product/orchestration/mobile-app-profiles/index.json',
  },
  {
    id: 'web-app-profile-index',
    schemaPath: 'knowledge/product/schemas/web-app-profile-index.schema.json',
    dataPath: 'knowledge/product/orchestration/web-app-profiles/index.json',
  },
  {
    id: 'user-facing-vocabulary',
    schemaPath: 'knowledge/product/schemas/user-facing-vocabulary.schema.json',
    dataPath: 'knowledge/product/orchestration/user-facing-vocabulary.json',
  },
  {
    id: 'training-catalog',
    schemaPath: 'knowledge/product/schemas/training-catalog.schema.json',
    dataPath: 'knowledge/product/orchestration/training-catalog.json',
  },
  {
    id: 'hearing-scenarios',
    schemaPath: 'knowledge/product/schemas/hearing-scenarios.schema.json',
    dataPath: 'knowledge/product/orchestration/hearing-scenarios.json',
  },
  {
    id: 'customer-decision-template-aidlc-inception',
    schemaPath: 'knowledge/product/schemas/customer-decision-template.schema.json',
    dataPath: 'knowledge/product/orchestration/customer-decision-templates/aidlc-inception.json',
  },
  {
    id: 'customer-decision-template-bolt-review',
    schemaPath: 'knowledge/product/schemas/customer-decision-template.schema.json',
    dataPath: 'knowledge/product/orchestration/customer-decision-templates/bolt-review.json',
  },
  {
    id: 'charter-decision-vocabulary',
    schemaPath: 'knowledge/product/schemas/charter-decision-vocabulary.schema.json',
    dataPath: 'knowledge/product/governance/charter-decision-vocabulary.json',
  },
  {
    id: 'work-inventory-taxonomy',
    schemaPath: 'knowledge/product/schemas/work-inventory-taxonomy.schema.json',
    dataPath: 'knowledge/product/governance/work-inventory-taxonomy.json',
  },
  {
    id: 'ui-component-registry',
    schemaPath: 'knowledge/product/schemas/ui-component-registry.schema.json',
    dataPath: 'knowledge/product/orchestration/ui-component-registry.json',
  },
  {
    id: 'accepted-pipeline-bindings',
    schemaPath: 'knowledge/product/schemas/accepted-pipeline-bindings.schema.json',
    dataPath: 'knowledge/product/orchestration/accepted-pipeline-bindings.json',
  },
  {
    id: 'decision-authority-policy',
    schemaPath: 'knowledge/product/schemas/decision-authority-policy.schema.json',
    dataPath: 'knowledge/product/governance/decision-authority-policy.json',
  },
  {
    id: 'specialist-catalog',
    schemaPath: 'knowledge/product/schemas/specialist-catalog.schema.json',
    dataPath: 'knowledge/product/orchestration/specialist-catalog.json',
  },
  {
    id: 'organization-operating-model',
    schemaPath: 'knowledge/product/schemas/organization-operating-model.schema.json',
    dataPath: 'knowledge/product/orchestration/organization-operating-model.json',
  },
  {
    id: 'organization-catalog',
    schemaPath: 'knowledge/product/schemas/organization-catalog.schema.json',
    dataPath: 'knowledge/product/orchestration/organization-catalog.json',
  },
  {
    id: 'cli-commands',
    schemaPath: 'knowledge/product/schemas/cli-commands.schema.json',
    dataPath: 'knowledge/product/governance/cli-commands.json',
  },
  {
    id: 'shell-command-policy',
    schemaPath: 'knowledge/product/schemas/shell-command-policy.schema.json',
    dataPath: 'knowledge/product/governance/shell-command-policy.json',
  },
  {
    id: 'restricted-action-kinds-policy',
    schemaPath: 'knowledge/product/schemas/restricted-action-kinds-policy.schema.json',
    dataPath: 'knowledge/product/governance/restricted-action-kinds-policy.json',
  },
  {
    id: 'voice-runtime-policy',
    schemaPath: 'knowledge/product/schemas/voice-runtime-policy.schema.json',
    dataPath: 'knowledge/product/governance/voice-runtime-policy.json',
  },
  {
    id: 'video-render-runtime-policy',
    schemaPath: 'knowledge/product/schemas/video-render-runtime-policy.schema.json',
    dataPath: 'knowledge/product/governance/video-render-runtime-policy.json',
  },
  {
    id: 'video-composition-template-registry',
    schemaPath: 'knowledge/product/schemas/video-composition-template-registry.schema.json',
    dataPath: 'knowledge/product/governance/video-composition-template-registry.json',
  },
  {
    id: 'service-runtime-policy',
    schemaPath: 'knowledge/product/schemas/service-runtime-policy.schema.json',
    dataPath: 'knowledge/product/governance/service-runtime-policy.json',
  },
  {
    id: 'autonomous-ops-policy',
    schemaPath: 'knowledge/product/schemas/autonomous-ops-policy.schema.json',
    dataPath: 'knowledge/product/governance/autonomous-ops-policy.json',
  },
  {
    id: 'autonomy-tier-policy',
    schemaPath: 'knowledge/product/schemas/autonomy-tier-policy.schema.json',
    dataPath: 'knowledge/product/governance/autonomy-tier-policy.json',
  },
  {
    id: 'factory-autonomy-policy',
    schemaPath: 'knowledge/product/schemas/factory-autonomy-policy.schema.json',
    dataPath: 'knowledge/product/governance/factory-autonomy-policy.json',
  },
  {
    id: 'tool-actuator-routing-policy',
    schemaPath: 'knowledge/product/schemas/tool-actuator-routing-policy.schema.json',
    dataPath: 'knowledge/product/governance/tool-actuator-routing-policy.json',
  },
  {
    id: 'cognitive-routing-palette',
    schemaPath: 'knowledge/product/schemas/cognitive-routing-palette.schema.json',
    dataPath: 'knowledge/product/governance/cognitive-routing-palette.json',
  },
  {
    id: 'media-backend-registry',
    schemaPath: 'knowledge/product/schemas/media-backend-registry.schema.json',
    dataPath: 'knowledge/product/governance/media-backends/media-generation.local_flux.json',
    dataDir: 'knowledge/product/governance/media-backends',
    arrayKey: 'backends',
    idKey: 'backend_id',
  },
  {
    id: 'provider-egress-policy',
    schemaPath: 'knowledge/product/schemas/provider-egress-policy.schema.json',
    dataPath: 'knowledge/product/governance/provider-egress-policy.json',
  },
  {
    id: 'voice-engine-registry',
    schemaPath: 'knowledge/product/schemas/voice-engine-registry.schema.json',
    dataPath: 'knowledge/product/governance/voice-engine-registry.json',
  },
  {
    id: 'presence-avatar-profiles',
    schemaPath: 'knowledge/product/schemas/presence-avatar-profiles.schema.json',
    dataPath: 'knowledge/product/presence/avatar-profiles.json',
  },
  {
    id: 'voice-tts-config',
    schemaPath: 'knowledge/product/schemas/voice-tts-config.schema.json',
    dataPath: 'knowledge/product/presence/voice-hub-tts.json',
  },
  {
    id: 'egress-policy',
    schemaPath: 'knowledge/product/schemas/egress-policy.schema.json',
    dataPath: 'knowledge/product/governance/egress-policy.json',
  },
  {
    id: 'tool-runtime-policy',
    schemaPath: 'knowledge/product/schemas/tool-runtime-policy.schema.json',
    dataPath: 'knowledge/product/governance/tool-runtime-policy.json',
  },
  {
    id: 'tool-runtime-registry',
    schemaPath: 'knowledge/product/schemas/tool-runtime-registry.schema.json',
    dataPath: 'knowledge/product/governance/tool-runtimes/mflux.json',
    dataDir: 'knowledge/product/governance/tool-runtimes',
    arrayKey: 'tools',
    idKey: 'tool_id',
  },
  {
    id: 'knowledge-feedback-policy',
    schemaPath: 'knowledge/product/schemas/knowledge-feedback-policy.schema.json',
    dataPath: 'knowledge/product/governance/knowledge-feedback-policy.json',
  },
  {
    id: 'knowledge-curation-slo',
    schemaPath: 'knowledge/product/schemas/knowledge-curation-slo.schema.json',
    dataPath: 'knowledge/product/governance/knowledge-curation-slo.json',
  },
  {
    id: 'knowledge-taxonomy',
    schemaPath: 'knowledge/product/schemas/knowledge-taxonomy.schema.json',
    dataPath: 'knowledge/product/governance/knowledge-taxonomy.json',
  },
];

/**
 * Read an RSP-11+ split registry directory: validate every per-item envelope
 * against the schema, enforce exactly-one-item + filename==id + shared-header
 * consistency, and return the merged payload for the generic contract check.
 */
function readSplitRegistryDirectory(
  check: CatalogCheck,
  validate: ReturnType<typeof compileSchema>,
  violations: string[]
): Record<string, unknown> | null {
  const dir = pathResolver.rootResolve(check.dataDir as string);
  if (!safeExistsSync(dir) || !safeLstat(dir).isDirectory()) {
    violations.push(`${check.id}: canonical directory is missing (${check.dataDir})`);
    return null;
  }
  const files = safeReaddir(dir)
    .filter((entry) => entry.endsWith('.json') && entry !== 'index.json')
    .sort();
  if (files.length === 0) {
    violations.push(`${check.id}: canonical directory is empty (${check.dataDir})`);
    return null;
  }
  const arrayKey = check.arrayKey as string;
  const idKey = check.idKey as string;
  const items: unknown[] = [];
  const seen = new Set<string>();
  let headers: Record<string, unknown> | null = null;
  for (const file of files) {
    const payload = readSafeJsonFile<Record<string, unknown>>(
      path.join(dir, file),
      `catalog ${check.dataDir}/${file}`
    );
    if (!validate(payload)) {
      for (const error of validate.errors || []) {
        violations.push(
          `${check.id}: ${file}${error.instancePath || '/'} ${error.message || 'schema violation'}`
        );
      }
      continue;
    }
    const raw = payload[arrayKey];
    if (!Array.isArray(raw) || raw.length !== 1) {
      violations.push(`${check.id}: ${file} must contain exactly one ${arrayKey} item`);
      continue;
    }
    const item = raw[0] as Record<string, unknown>;
    const id = String(item[idKey] || '');
    if (!id || `${id}.json` !== file) {
      violations.push(`${check.id}: ${file} must match its ${idKey} (${id})`);
      continue;
    }
    if (seen.has(id)) {
      violations.push(`${check.id}: duplicate ${idKey} in directory (${id})`);
      continue;
    }
    seen.add(id);
    items.push(item);
    const fileHeaders: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (key !== arrayKey && key !== '$schema') fileHeaders[key] = value;
    }
    if (!headers) headers = fileHeaders;
    else if (JSON.stringify(headers) !== JSON.stringify(fileHeaders)) {
      violations.push(`${check.id}: ${file} has inconsistent shared headers`);
    }
  }
  return { ...(headers || {}), [arrayKey]: items };
}

function validateCatalog(check: CatalogCheck, violations: string[], warnings: string[]) {
  const validate = compileSchema(pathResolver.rootResolve(check.schemaPath));
  const data = check.dataDir
    ? readSplitRegistryDirectory(check, validate, violations)
    : readSafeJsonFile<Record<string, unknown>>(
        pathResolver.rootResolve(check.dataPath),
        `catalog ${check.dataPath}`
      );
  if (!data) return;
  const ok = validate(data);
  if (!ok) {
    for (const error of validate.errors || []) {
      violations.push(
        `${check.id}: ${error.instancePath || '/'} ${error.message || 'schema violation'}`
      );
    }
  }

  if (check.id === 'service-endpoints') {
    const typed = data as {
      default_pattern?: string;
      services?: Record<string, { base_url?: string; intent_aliases?: string[] }>;
    };
    const services = typed.services || {};
    if (Object.keys(services).length === 0) {
      violations.push('service-endpoints: services must not be empty');
    }

    const directory = pathResolver.rootResolve('knowledge/product/orchestration/service-endpoints');
    if (!safeExistsSync(directory)) {
      violations.push('service-endpoints: canonical directory is missing');
      return;
    }

    const fileNames = safeReaddir(directory)
      .filter((entry) => entry.endsWith('.json'))
      .sort();
    if (fileNames.length === 0) {
      violations.push('service-endpoints: canonical directory is empty');
      return;
    }

    const directoryServiceIds: string[] = [];
    for (const fileName of fileNames) {
      const filePath = pathResolver.rootResolve(path.join(directory, fileName));
      const payload = readSafeJsonFile<typeof typed>(filePath, `service endpoint ${fileName}`) as {
        default_pattern?: string;
        services?: Record<string, unknown>;
      };
      const snapshotServices = typed.services || {};
      if (!validate(payload)) {
        for (const error of validate.errors || []) {
          violations.push(
            `service-endpoints: ${fileName}${error.instancePath || '/'} ${error.message || 'schema violation'}`
          );
        }
      }
      const payloadServices = payload.services || {};
      const payloadServiceIds = Object.keys(payloadServices);
      if (payloadServiceIds.length !== 1) {
        violations.push(`service-endpoints: ${fileName} must contain exactly one service`);
        continue;
      }
      const serviceId = payloadServiceIds[0];
      if (fileName.replace(/\.json$/i, '') !== serviceId) {
        violations.push(`service-endpoints: ${fileName} must match service id ${serviceId}`);
      }
      if (payload.default_pattern !== typed.default_pattern) {
        violations.push(`service-endpoints: ${fileName} default_pattern must match the snapshot`);
      }
      const snapshotAliasList = snapshotServices[serviceId]?.intent_aliases || [];
      const payloadAliasList =
        (payloadServices[serviceId] as { intent_aliases?: string[] } | undefined)?.intent_aliases ||
        [];
      if (JSON.stringify(snapshotAliasList) !== JSON.stringify(payloadAliasList)) {
        violations.push(`service-endpoints: ${fileName} intent_aliases must match the snapshot`);
      }
      directoryServiceIds.push(serviceId);
    }

    const snapshotServiceIds = Object.keys(services).sort();
    if (directoryServiceIds.sort().join(',') !== snapshotServiceIds.join(',')) {
      violations.push('service-endpoints: directory services must match snapshot services');
    }
  }

  if (check.id === 'browser-passkey-providers') {
    const typed = data as { default_provider?: string; providers?: Record<string, unknown> };
    if (!typed.providers?.[String(typed.default_provider || '')]) {
      violations.push('browser-passkey-providers: default_provider must exist in providers');
    }
  }

  if (check.id === 'browser-execution-presets') {
    const typed = data as { default_preset?: string; presets?: Record<string, unknown> };
    if (!typed.presets?.[String(typed.default_preset || '')]) {
      violations.push('browser-execution-presets: default_preset must exist in presets');
    }
  }

  if (check.id === 'actuator-request-archetypes') {
    const typed = data as { default_archetype?: string; archetypes?: Array<{ id?: string }> };
    const ids = new Set((typed.archetypes || []).map((item) => String(item.id || '')));
    if (!ids.has(String(typed.default_archetype || ''))) {
      violations.push('actuator-request-archetypes: default_archetype must exist in archetypes');
    }
  }

  if (check.id === 'mobile-app-profile-index' || check.id === 'web-app-profile-index') {
    const typed = data as { profiles?: Array<{ path?: string }> };
    for (const profile of typed.profiles || []) {
      const profilePath = String(profile.path || '');
      if (!profilePath) continue;
      if (!safeExistsSync(pathResolver.rootResolve(profilePath))) {
        violations.push(`${check.id}: referenced profile not found (${profilePath})`);
      }
    }
  }

  if (check.id === 'user-facing-vocabulary') {
    validateUserFacingVocabulary(data, violations, warnings);
  }

  if (check.id === 'accepted-pipeline-bindings') {
    const typed = data as {
      bindings?: Array<{
        scope?: {
          tier?: string;
          tenant_slug?: string;
          organization_id?: string;
          project_id?: string;
        };
      }>;
    };
    for (const binding of typed.bindings || []) {
      if (
        binding.scope?.tier !== 'public' ||
        binding.scope.tenant_slug ||
        binding.scope.organization_id ||
        binding.scope.project_id
      ) {
        violations.push(
          'accepted-pipeline-bindings: public product catalog may contain only unscoped public bindings'
        );
      }
    }
  }

  if (check.id === 'specialist-catalog') {
    const typed = data as { version?: string; specialists?: Record<string, unknown> };
    const specialists = typed.specialists || {};
    if (Object.keys(specialists).length === 0) {
      violations.push('specialist-catalog: specialists must not be empty');
    }

    const directory = pathResolver.rootResolve('knowledge/product/orchestration/specialists');
    if (!safeExistsSync(directory)) {
      violations.push('specialist-catalog: canonical directory is missing');
      return;
    }

    const fileNames = safeReaddir(directory)
      .filter((entry) => entry.endsWith('.json'))
      .sort();
    if (fileNames.length === 0) {
      violations.push('specialist-catalog: canonical directory is empty');
      return;
    }

    const directoryIds: string[] = [];
    for (const fileName of fileNames) {
      const filePath = pathResolver.rootResolve(path.join(directory, fileName));
      const payload = readSafeJsonFile<typeof typed>(
        filePath,
        `specialist catalog ${fileName}`
      ) as {
        version?: string;
        specialists?: Record<string, unknown>;
      };
      if (!validate(payload)) {
        for (const error of validate.errors || []) {
          violations.push(
            `specialist-catalog: ${fileName}${error.instancePath || '/'} ${error.message || 'schema violation'}`
          );
        }
      }
      const payloadSpecialists = payload.specialists || {};
      const specialistIds = Object.keys(payloadSpecialists);
      if (specialistIds.length !== 1) {
        violations.push(`specialist-catalog: ${fileName} must contain exactly one specialist`);
        continue;
      }
      const specialistId = specialistIds[0];
      if (fileName.replace(/\.json$/i, '') !== specialistId) {
        violations.push(`specialist-catalog: ${fileName} must match specialist id ${specialistId}`);
      }
      if (payload.version !== typed.version) {
        violations.push(`specialist-catalog: ${fileName} version must match the snapshot`);
      }
      directoryIds.push(specialistId);
    }

    if (directoryIds.sort().join(',') !== Object.keys(specialists).sort().join(',')) {
      violations.push('specialist-catalog: directory specialists must match snapshot specialists');
    }
  }
}

type VocabularyEntry = Record<string, string>;
interface VocabularyCatalogShape {
  default_locale?: string;
  required_locales?: string[];
  domains?: Record<string, Record<string, VocabularyEntry>>;
}

// I18N-02: directories scanned for both directions of the code<->catalog
// cross-check below. `renderStatus`'s STATUS_KEY_MAP lives inside
// ux-vocabulary.ts itself, so scanning libs/core already covers it for the
// unused-key (reverse) check even though it is not one of the literal call
// patterns scanned for the undefined-key (forward) check.
const VOCABULARY_SCAN_DIRS = [
  'libs/core',
  'scripts',
  'presence/displays/presence-studio',
  'presence/displays/operator-surface/src',
  'presence/displays/concierge/src',
  'satellites',
  'tests',
];

function collectSourceFiles(rootRelativeDirs: string[]): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    if (!safeExistsSync(dir)) return;
    for (const entry of safeReaddir(dir) as string[]) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.next' || entry === '.git') {
        continue;
      }
      const full = path.join(dir, entry);
      const stat = safeStat(full);
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (/\.(ts|tsx)$/.test(entry)) files.push(full);
    }
  };
  for (const rel of rootRelativeDirs) walk(pathResolver.rootResolve(rel));
  return files;
}

// Forward direction: a `t`, `uxText`, `uxLabel`, or `renderVocabularyText`
// call whose literal key argument does not resolve against the catalog.
// Restricted to these named call patterns (not a bare `t(` scan across every
// directory) because `scripts/onboarding/onboarding_wizard.ts` defines its own
// unrelated two-argument `t(en, ja)` helper — a bare-`t(` scan would
// misidentify its calls as vocabulary-key references and fail on every one
// of them. `scripts/cli.ts` is the one script-level exception: its local
// `t()` is a verified thin delegate to the core vocabulary `t()` (I18N-02),
// so it is scanned by name.
//
// `uxTextOr` is deliberately excluded: per its own doc comment it is the
// "fallback-carrying variant for DYNAMIC keys only" — a key it references is
// allowed not to resolve (that's the point of the fallback argument), so
// checking it here would turn an intentional escape hatch into a build
// failure.
const KNOWN_KEY_CALL_RE = /\b(?:uxText|uxLabel|renderVocabularyText)\(\s*'([^']+)'/g;
const CLI_T_CALL_RE = /\bt\(\s*'([^']+)'/g;

/**
 * Pure core of the forward code→catalog check.
 *
 * `sources` maps a repo-relative label to that file's text, and `resolveKey`
 * answers whether a key exists (throwing on ambiguity). Keeping the scan
 * separate from the reading is what lets the suite exercise it with fixture
 * text instead of writing a file into the repo and re-running the checker as a
 * subprocess — the pattern check_mission_gate_docs.ts already uses.
 */
export function collectUndefinedKeyReferenceViolations(
  sources: Record<string, string>,
  resolveKey: (key: string) => unknown = resolveVocabularyEntry
): string[] {
  const violations: string[] = [];
  for (const [label, source] of Object.entries(sources)) {
    // Only scripts/cli.ts uses the bare `t('…')` form; scanning every file for
    // it would collide with unrelated one-letter helpers.
    const normalizedLabel = label.replaceAll('\\', '/');
    const isCliScript =
      normalizedLabel === 'scripts/cli.ts' || normalizedLabel.endsWith('/scripts/cli.ts');
    const matches = [
      ...source.matchAll(KNOWN_KEY_CALL_RE),
      ...(isCliScript ? source.matchAll(CLI_T_CALL_RE) : []),
    ];
    for (const match of matches) {
      const key = match[1];
      try {
        if (!resolveKey(key)) {
          violations.push(`user-facing-vocabulary: ${label} references undefined key "${key}"`);
        }
      } catch (error) {
        violations.push(
          `user-facing-vocabulary: ${label} references ambiguous key "${key}" (${(error as Error).message})`
        );
      }
    }
  }
  return violations;
}

function findUndefinedKeyReferences(files: string[]): string[] {
  const sources: Record<string, string> = {};
  for (const file of files) {
    const label = path.relative(pathResolver.rootDir(), file);
    sources[label] = readCatalogTextFile(file, label);
  }
  return collectUndefinedKeyReferenceViolations(sources);
}

/**
 * Reverse direction: a catalog key that no scanned file references as a
 * quoted string literal at all (not restricted to the call patterns above —
 * this also catches `STATUS_KEY_MAP`/`keyMap` object-literal values that are
 * vocabulary keys but not passed directly to a `t()`-shaped call).
 *
 * Policy: **warning, not a build failure.** Unlike the forward check (a
 * literal string that fails to resolve is unambiguously a typo/bug), "no
 * quoted-literal occurrence anywhere in the scanned trees" has real false
 * positive risk — a key can legitimately be referenced only via a template
 * literal or computed key (`` uxText(`chronos_qa_action_${id}`) ``) that this
 * regex-based scan cannot see. Failing the build on a heuristic with known
 * blind spots would make `check:catalogs` untrustworthy; surfacing it as a
 * warning keeps the signal (catalog hygiene, dead-key cleanup) without that
 * risk. I18N-08's translation-ops audit is the place to make this stricter
 * once a lower-false-positive detector exists.
 */
/** Raw quoted substrings, not a language parser: comments and escapes count too.
 * Every consecutive delimiter pair is considered, including overlapping pairs.
 */
function indexQuotedSegments(haystack: string, quote: string, maxLength: number): Set<string> {
  const values = new Set<string>();
  let opening = haystack.indexOf(quote);
  while (opening >= 0) {
    const closing = haystack.indexOf(quote, opening + 1);
    if (closing < 0) break;
    if (closing - opening - 1 <= maxLength) {
      values.add(haystack.slice(opening + 1, closing));
    }
    opening = closing;
  }
  return values;
}

export function findUnusedVocabularyKeys(
  catalog: VocabularyCatalogShape,
  haystack: string
): string[] {
  let maxLength = 0;
  for (const [namespace, entries] of Object.entries(catalog.domains || {})) {
    for (const key of Object.keys(entries || {})) {
      maxLength = Math.max(maxLength, key.length, namespace.length + 1 + key.length);
    }
  }
  const singleQuoted = indexQuotedSegments(haystack, "'", maxLength);
  const doubleQuoted = indexQuotedSegments(haystack, '"', maxLength);
  const referenced = (value: string): boolean =>
    (value.includes("'") ? haystack.includes(`'${value}'`) : singleQuoted.has(value)) ||
    (value.includes('"') ? haystack.includes(`"${value}"`) : doubleQuoted.has(value));
  const unused: string[] = [];
  for (const [namespace, entries] of Object.entries(catalog.domains || {})) {
    for (const key of Object.keys(entries || {})) {
      if (!referenced(key) && !referenced(`${namespace}:${key}`)) {
        unused.push(
          `user-facing-vocabulary: ${namespace}.${key} is not referenced anywhere scanned`
        );
      }
    }
  }
  return unused;
}

/**
 * Pure core of the vocabulary catalog checks: required locales present for
 * every key, and placeholders consistent across locales for the same key.
 *
 * Takes the parsed catalog and returns violations, so the suite can assert on a
 * fixture catalog rather than editing the repository's real
 * user-facing-vocabulary.json and restoring it afterwards. That editing was the
 * source of cross-file interference: vitest runs files in parallel, so any suite
 * reading the catalog while it was deliberately broken saw the injected drift.
 */
export function collectVocabularyCatalogViolations(data: Record<string, unknown>): string[] {
  const violations: string[] = [];
  const typed = data as VocabularyCatalogShape;
  const defaultLocale = String(typed.default_locale || '');
  const requiredLocales = typed.required_locales || [];
  const domains = typed.domains || {};

  if (!defaultLocale) {
    violations.push('user-facing-vocabulary: default_locale must not be empty');
  }
  if (requiredLocales.length === 0) {
    violations.push('user-facing-vocabulary: required_locales must not be empty');
  }
  if (defaultLocale && requiredLocales.length > 0 && !requiredLocales.includes(defaultLocale)) {
    violations.push(
      `user-facing-vocabulary: default_locale "${defaultLocale}" must be a member of required_locales`
    );
  }

  for (const [domainName, domainEntries] of Object.entries(domains)) {
    for (const [entryKey, localized] of Object.entries(domainEntries || {})) {
      // Every required locale must be present (not just default_locale —
      // I18N-02 closes the gap where a `ja`-missing key silently passed).
      for (const locale of requiredLocales) {
        if (!localized[locale]) {
          violations.push(
            `user-facing-vocabulary: ${domainName}.${entryKey} must define required locale "${locale}"`
          );
        }
      }
      // Placeholders must match across locales for the same key (en has
      // `{name}`, ja does not -> fail).
      const localeTexts = requiredLocales
        .filter((locale) => typeof localized[locale] === 'string')
        .map((locale) => ({ locale, text: localized[locale] }));
      if (localeTexts.length > 1) {
        const reference = localeTexts[0];
        const referencePlaceholders = extractPlaceholderNames(reference.text).sort().join(',');
        for (const other of localeTexts.slice(1)) {
          const otherPlaceholders = extractPlaceholderNames(other.text).sort().join(',');
          if (otherPlaceholders !== referencePlaceholders) {
            violations.push(
              `user-facing-vocabulary: ${domainName}.${entryKey} placeholders differ between "${reference.locale}" (${referencePlaceholders || 'none'}) and "${other.locale}" (${otherPlaceholders || 'none'})`
            );
          }
        }
      }
    }
  }

  return violations;
}

function validateUserFacingVocabulary(
  data: Record<string, unknown>,
  violations: string[],
  warnings: string[]
) {
  violations.push(...collectVocabularyCatalogViolations(data));

  const files = collectSourceFiles(VOCABULARY_SCAN_DIRS);
  violations.push(...findUndefinedKeyReferences(files));

  const haystack = files
    .map((file) => readCatalogTextFile(file, path.relative(pathResolver.rootDir(), file)))
    .join('\n');
  warnings.push(...findUnusedVocabularyKeys(data as VocabularyCatalogShape, haystack));
}

export interface ThemeEntryShape {
  colors?: Record<string, string>;
  fonts?: Record<string, string>;
}

export interface ThemeCatalogShape {
  default_theme?: string;
  themes?: Record<string, ThemeEntryShape>;
}

/**
 * Pure core of the theme-catalog drift check.
 *
 * The generated design tokens are the source of truth; a theme catalog must
 * reproduce them exactly. Comparing supplied data rather than re-reading the
 * repository means the suite can assert on a drifted fixture without editing
 * `themes.json` in place — an edit that other suites running in parallel would
 * otherwise observe.
 */
export function collectThemeCatalogViolations(input: {
  label: string;
  catalog: ThemeCatalogShape;
  expectedThemes: Record<string, ThemeEntryShape>;
  isRootThemesCatalog: boolean;
}): string[] {
  const violations: string[] = [];
  const { label, catalog, expectedThemes, isRootThemesCatalog } = input;

  if (isRootThemesCatalog && catalog.default_theme !== 'kyberion-standard') {
    violations.push(`design-tokens: ${label} default_theme must be kyberion-standard`);
  }

  for (const themeName of ['kyberion-standard', 'kyberion-sovereign'] as const) {
    const actual = catalog.themes?.[themeName];
    const expected = expectedThemes[themeName];
    if (!expected) continue;
    if (
      JSON.stringify(actual?.colors) !== JSON.stringify(expected.colors) ||
      JSON.stringify(actual?.fonts) !== JSON.stringify(expected.fonts)
    ) {
      violations.push(`design-tokens: ${label} ${themeName} drift`);
    }
  }
  return violations;
}

function validateDesignTokenCatalog(violations: string[]) {
  const tokens = readKyberionDesignTokens();
  const expectedTokenBlock = renderKyberionDesignTokenBlock(tokens);
  const expectedUiTokenBlock = renderKyberionUiTokenBlock(tokens);
  const expectedTailwindBlock = renderKyberionTailwindColorsBlock();
  const expectedThemes = expectedKyberionThemeEntries(tokens);

  const tokenFiles = [
    'presence/displays/concierge/src/app/ops/globals.css',
    'presence/displays/operator-surface/src/app/globals.css',
    'presence/displays/presence-studio/static/design-tokens.css',
    'presence/displays/computer-surface/static/design-tokens.css',
  ].map((relativePath) => pathResolver.rootResolve(relativePath));

  for (const filePath of tokenFiles) {
    if (!safeExistsSync(filePath)) {
      violations.push(
        `design-tokens: missing file ${path.relative(pathResolver.rootDir(), filePath)}`
      );
      continue;
    }
    const actual = normalizeDesignTokenLineEndings(readCatalogTextFile(filePath)).trim();
    if (filePath.endsWith('globals.css')) {
      const tokenBlock = extractKyberionTokenBlock(actual);
      if (tokenBlock !== expectedTokenBlock) {
        violations.push(
          `design-tokens: token block drift in ${path.relative(pathResolver.rootDir(), filePath)}`
        );
      }
      if (extractKyberionUiTokenBlock(actual) !== expectedUiTokenBlock) {
        violations.push(
          `design-tokens: ui token block drift in ${path.relative(pathResolver.rootDir(), filePath)}`
        );
      }
      continue;
    }
    if (actual !== `${expectedTokenBlock}\n\n${expectedUiTokenBlock}`) {
      violations.push(
        `design-tokens: token block drift in ${path.relative(pathResolver.rootDir(), filePath)}`
      );
    }
  }

  // UI-02: concierge carries only the --kb-ui-* layer; every surface carries
  // the generated component stylesheet.
  const generatedUiFiles: Array<[string, string]> = [
    ['presence/displays/concierge/src/app/kyberion-ui-tokens.css', `${expectedUiTokenBlock}\n`],
    // PA-03: the local pads get the same --kb-ui-* only layer.
    ['scripts/lib/pad-ui/design-tokens.css', `${expectedUiTokenBlock}\n`],
    // CD-07: the customer-room display gets the same --kb-ui-* only layer.
    ['presence/displays/customer-room/static/kyberion-ui-tokens.css', `${expectedUiTokenBlock}\n`],
  ];
  const stylesheetSourcePath = pathResolver.rootResolve(KB_UI_STYLESHEET_SOURCE);
  if (!safeExistsSync(stylesheetSourcePath)) {
    violations.push(`design-tokens: missing file ${KB_UI_STYLESHEET_SOURCE}`);
  } else {
    const expectedStylesheet = renderKyberionUiStylesheet(
      concatKyberionUiStylesheetSources((relativePath) =>
        readCatalogTextFile(pathResolver.rootResolve(relativePath))
      )
    );
    for (const relativePath of [
      'presence/displays/operator-surface/src/app/kyberion-ui.css',
      'presence/displays/presence-studio/static/kyberion-ui.css',
      'presence/displays/computer-surface/static/kyberion-ui.css',
      'presence/displays/concierge/src/app/kyberion-ui.css',
      'scripts/lib/pad-ui/kyberion-ui.css',
      'presence/displays/customer-room/static/kyberion-ui.css',
    ]) {
      generatedUiFiles.push([relativePath, expectedStylesheet]);
    }
  }
  for (const [relativePath, expected] of generatedUiFiles) {
    const filePath = pathResolver.rootResolve(relativePath);
    if (!safeExistsSync(filePath)) {
      violations.push(`design-tokens: missing file ${relativePath}`);
    } else if (normalizeDesignTokenLineEndings(readCatalogTextFile(filePath)) !== expected) {
      violations.push(`design-tokens: generated UI stylesheet drift in ${relativePath}`);
    }
  }

  const tailwindPath = pathResolver.rootResolve('presence/displays/concierge/tailwind.config.cjs');
  if (!safeExistsSync(tailwindPath)) {
    violations.push('design-tokens: missing tailwind.config.cjs');
  } else {
    const tailwindText = normalizeDesignTokenLineEndings(readCatalogTextFile(tailwindPath));
    if (!tailwindText.includes(expectedTailwindBlock)) {
      violations.push('design-tokens: kyberion tailwind color block drift');
    }
  }

  const themeFiles = [
    'knowledge/public/design-patterns/media-templates/themes.json',
    'knowledge/public/design-patterns/media-templates/themes/themes.json',
  ].map((relativePath) => pathResolver.rootResolve(relativePath));

  for (const filePath of themeFiles) {
    if (!safeExistsSync(filePath)) {
      violations.push(
        `design-tokens: missing file ${path.relative(pathResolver.rootDir(), filePath)}`
      );
      continue;
    }
    const raw = readSafeJsonFile<ThemeCatalogShape>(filePath, `theme catalog ${filePath}`);
    violations.push(
      ...collectThemeCatalogViolations({
        label: path.relative(pathResolver.rootDir(), filePath),
        catalog: raw,
        expectedThemes,
        // Only the flat catalog declares default_theme; the decomposed copy
        // under themes/ inherits it.
        isRootThemesCatalog: path.basename(path.dirname(filePath)) !== 'themes',
      })
    );
  }

  // E2E-02: the flat catalog and the decomposed directory copy are a generated
  // pair; their theme maps must stay identical so neither drifts silently.
  try {
    const flat = readSafeJsonFile<{ themes?: Record<string, unknown> }>(
      themeFiles[0],
      'flat theme catalog'
    );
    const nested = readSafeJsonFile<{ themes?: Record<string, unknown> }>(
      themeFiles[1],
      'nested theme catalog'
    );
    if (JSON.stringify(flat.themes || {}) !== JSON.stringify(nested.themes || {})) {
      violations.push(
        'design-tokens: themes.json and themes/themes.json theme maps diverged. Run pnpm tsx scripts/generate/generate_design_tokens.ts and align manual edits.'
      );
    }
  } catch {
    // missing-file violations are already reported above
  }
}

function validateCapabilitiesGuideDrift(violations: string[]) {
  const guidePath = pathResolver.rootResolve('CAPABILITIES_GUIDE.md');
  if (!safeExistsSync(guidePath)) {
    violations.push('capabilities-guide: CAPABILITIES_GUIDE.md is missing');
    return;
  }
  const guide = readCatalogTextFile(guidePath);
  const catalog = loadActuatorManifestCatalog();
  const totalMatch = guide.match(/Total Actuators:\s*(\d+)/u);
  const guideTotal = totalMatch ? Number(totalMatch[1]) : NaN;
  if (guideTotal !== catalog.length) {
    violations.push(
      `capabilities-guide: Total Actuators mismatch (${guideTotal} !== ${catalog.length})`
    );
  }
  if (
    !/\|\s*Actuator\s*\|\s*Description\s*\|\s*Version\s*\|\s*Ops Count\s*\|\s*Ops\s*\|\s*Prerequisites\s*\|\s*Contract Schema\s*\|\s*Path\s*\|/u.test(
      guide
    )
  ) {
    violations.push('capabilities-guide: generated table must include Prerequisites column');
  }
  for (const entry of catalog) {
    if (!guide.includes(`\`${entry.n}\``)) {
      violations.push(`capabilities-guide: missing actuator ${entry.n}`);
    }
  }
}

/**
 * Every governance-root JSON file is a governed catalog or an explicitly
 * documented compatibility artifact. Keeping this check directory-driven
 * prevents new policy JSON from silently bypassing schema validation.
 */
export function findUnreferencedGovernanceCatalogs(input: {
  catalogs: readonly GovernanceCatalogMetadata[];
  sourceFiles: Readonly<Record<string, string>>;
}): string[] {
  const sourceText = Object.values(input.sourceFiles).join('\n');
  const isReferenced = (fileName: string): boolean =>
    sourceText.includes(`governance/${fileName}`) ||
    sourceText.includes(`'${fileName}'`) ||
    sourceText.includes(`"${fileName}"`) ||
    sourceText.includes(`\`${fileName}\``);
  return input.catalogs
    .filter((catalog) => !catalog.documentationOnly && !isReferenced(catalog.fileName))
    .map((catalog) => catalog.fileName)
    .sort();
}

export function findGenericGovernanceCatalogs(
  catalogs: readonly GovernanceCatalogMetadata[]
): string[] {
  return catalogs
    .filter((catalog) => catalog.schemaRef === GENERIC_GOVERNANCE_SCHEMA_REF)
    .map((catalog) => catalog.fileName)
    .sort();
}

function collectGovernanceRuntimeSourceFiles(): Record<string, string> {
  const sourceFiles: Record<string, string> = {};
  for (const rootName of ['libs', 'scripts', 'presence', 'satellites']) {
    const root = pathResolver.rootResolve(rootName);
    if (!safeExistsSync(root)) continue;
    for (const file of getAllFiles(root)) {
      if (
        !/\.(?:ts|tsx|js|jsx|mjs|cjs)$/u.test(file) ||
        file
          .split(path.sep)
          .some((segment) =>
            new Set(['.next', 'build', 'coverage', 'dist', 'node_modules']).has(segment)
          ) ||
        file.endsWith('.test.ts') ||
        file.endsWith('.test.tsx') ||
        file.endsWith('.test.js')
      )
        continue;
      const relative = path.relative(pathResolver.rootDir(), file).split(path.sep).join('/');
      sourceFiles[relative] = readCatalogTextFile(file, relative);
    }
  }
  // Manifest-driven checkers resolve their governed catalogs from the CI gate
  // manifest rather than embedding each catalog path in production code. Keep
  // those declarations visible to the unreferenced-catalog audit.
  const gateManifestPath = pathResolver.rootResolve('knowledge/product/governance/ci-gates.json');
  if (safeExistsSync(gateManifestPath)) {
    sourceFiles['knowledge/product/governance/ci-gates.json'] = readCatalogTextFile(
      gateManifestPath,
      'knowledge/product/governance/ci-gates.json'
    );
  }
  return sourceFiles;
}

function validateGovernanceCatalogMetadata(violations: string[]) {
  const relativeRoot = 'knowledge/product/governance';
  const root = pathResolver.rootResolve(relativeRoot);
  const contractsPath = pathResolver.rootResolve(
    'knowledge/product/governance/governance-catalog-contracts.json'
  );
  const contracts = readSafeJsonFile<GovernanceCatalogContracts>(
    contractsPath,
    'governance catalog contracts'
  );
  const backedCatalogs = new Set<string>();
  const catalogs: GovernanceCatalogMetadata[] = [];
  for (const fileName of safeReaddir(root)
    .filter((entry) => entry.endsWith('.json'))
    .sort()) {
    const relativePath = `${relativeRoot}/${fileName}`;
    const filePath = pathResolver.rootResolve(relativePath);
    let payload: Record<string, unknown>;
    try {
      payload = readSafeJsonFile<Record<string, unknown>>(
        filePath,
        `governance catalog ${relativePath}`
      );
    } catch (error) {
      violations.push(
        `governance-catalog: ${relativePath} is not valid JSON (${error instanceof Error ? error.message : String(error)})`
      );
      continue;
    }

    catalogs.push({
      fileName,
      documentationOnly: payload.documentation_only === true,
      schemaRef: typeof payload.$schema === 'string' ? payload.$schema.trim() : undefined,
    });

    const schemaRef = payload.$schema;
    if (typeof schemaRef !== 'string' || schemaRef.trim() === '') {
      if (payload.documentation_only !== true) {
        violations.push(
          `governance-catalog: ${relativePath} must declare $schema or documentation_only=true`
        );
      }
      continue;
    }

    if (/^https?:\/\//u.test(schemaRef)) continue;
    if (schemaRef === GENERIC_GOVERNANCE_SCHEMA_REF) {
      backedCatalogs.add(fileName);
      const requiredKeys = contracts.catalogs[fileName];
      if (!requiredKeys) {
        violations.push(
          `governance-catalog: ${relativePath} uses the envelope schema without a domain contract`
        );
        continue;
      }
      for (const key of requiredKeys) {
        if (!(key in payload)) {
          violations.push(
            `governance-catalog: ${relativePath} is missing contracted top-level key ${key}`
          );
        }
      }
      continue;
    }
    const schemaPath = pathResolver.rootResolve(path.join(relativeRoot, schemaRef));
    if (!safeExistsSync(schemaPath)) {
      violations.push(`governance-catalog: ${relativePath} references missing schema ${schemaRef}`);
    } else {
      // A dedicated schema is a stronger replacement for the generic envelope.
      // Keep the legacy top-level contract check while the contract registry is
      // gradually migrated to dedicated schemas.
      backedCatalogs.add(fileName);
      const requiredKeys = contracts.catalogs[fileName];
      for (const key of requiredKeys || []) {
        if (!(key in payload)) {
          violations.push(
            `governance-catalog: ${relativePath} is missing contracted top-level key ${key}`
          );
        }
      }
    }
  }
  for (const fileName of findGenericGovernanceCatalogs(catalogs)) {
    violations.push(
      `governance-catalog: ${relativeRoot}/${fileName} must use a dedicated schema; generic envelope is retired`
    );
  }
  for (const fileName of Object.keys(contracts.catalogs)) {
    if (!backedCatalogs.has(fileName)) {
      violations.push(
        `governance-catalog: contract entry ${fileName} is not backed by a declared schema`
      );
    }
  }

  for (const fileName of findUnreferencedGovernanceCatalogs({
    catalogs,
    sourceFiles: collectGovernanceRuntimeSourceFiles(),
  })) {
    violations.push(
      `governance-catalog: ${relativeRoot}/${fileName} is not referenced by production source; declare documentation_only=true or add a runtime loader`
    );
  }
}

export const runCheckCatalogIntegrity = defineScript({
  name: 'check:catalogs',
  flags: [],
  run(context) {
    const result = runCatalogIntegrityCheck(context.json ? undefined : context.print);
    context.print(result);
    return result;
  },
});

export function runCatalogIntegrityCheck(print: (value: unknown) => void = () => undefined): {
  status: 'passed';
  warnings: string[];
} {
  const violations: string[] = [];
  const warnings: string[] = [];
  for (const check of CHECKS) {
    validateCatalog(check, violations, warnings);
  }
  validateGovernanceCatalogMetadata(violations);
  validateDesignTokenCatalog(violations);
  validateCapabilitiesGuideDrift(violations);

  const indexUpToDate = generateIndex(true);
  if (!indexUpToDate) {
    violations.push(
      'knowledge: _index.md is out of date (or knowledge frontmatter is invalid). Run pnpm generate:knowledge-index to update.'
    );
  }

  if (warnings.length > 0) {
    print('[check:catalogs] warnings (non-fatal):');
    for (const warning of warnings.sort()) {
      print(`- ${warning}`);
    }
  }

  if (violations.length > 0) {
    throw new ScriptExitError(
      1,
      ['violations detected:', ...violations.sort().map((violation) => `- ${violation}`)].join('\n')
    );
  }

  return { status: 'passed', warnings };
}

// Guarded so importing the pure collectors above does not run the whole
// repository check as a side effect.
if (
  isDirectScript(import.meta.url, 'check_catalog_integrity.ts') ||
  isDirectScript(import.meta.url, 'check_catalog_integrity.js')
)
  void runCheckCatalogIntegrity();
