/** DH-07: generate the declaration/provider/consumer seam graph. */
import { loadCoreSeamBindings } from '../bindings.js';
import { readTextFile } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExistsSync, safeLstat } from '@agent/core/secure-io';
import { defineGenerator, isDirectScript } from '../lib/harness.js';

/** Stability vocabulary from docs/developer/EXTENSION_POINTS.md §1. */
type SeamStability = 'stable' | 'beta' | 'internal';

interface SeamRoleEntry {
  declaration: string;
  consumers: string[];
  /**
   * One-line purpose for the generated seam index. When omitted, the first
   * sentence of the declaration file's leading doc comment is used — the
   * completeness rule fails when neither yields a line, so a new seam must
   * carry a purpose from the start.
   */
  purpose?: string;
  /**
   * Extension-point stability tier. Defaults to `internal`; mark `beta` for
   * seams that are intended provider-facing extension points (named seams an
   * outside implementation may register into).
   */
  stability?: SeamStability;
}

const SEAM_ROLES: Record<string, SeamRoleEntry> = {
  'screen.capture-backend': {
    declaration: 'libs/core/virtual/screen-capture-bridge.ts',
    consumers: ['libs/core/virtual/screen-capture-bridge.ts'],
    purpose: 'Screen-capture backends for the virtual perception surface.',
  },
  'virtual-device-inventory': {
    declaration: 'libs/core/virtual/virtual-device-inventory-bridge.ts',
    consumers: ['libs/core/virtual/virtual-device-inventory-bridge.ts'],
  },
  'intent:param-extract': {
    declaration: 'libs/core/intent/intent-resolution.ts',
    consumers: ['libs/core/intent/intent-resolution.ts'],
  },
  'question-profile-provider': {
    declaration: 'libs/core/intent/question-resolver.ts',
    consumers: ['libs/core/intent/question-resolver.ts'],
  },
  'surface-task-reply-section': {
    declaration: 'libs/core/surface/surface-runtime-helpers.ts',
    consumers: ['libs/core/surface/surface-runtime-helpers.ts'],
    purpose: 'Renders the task-reply section of a surface response.',
  },
  'a2a-route': {
    declaration: 'libs/core/mesh/a2a-route-port.ts',
    consumers: ['libs/core/mesh/a2a-bridge.ts'],
    purpose: 'A2A message-envelope routing between agent peers.',
  },
  'camera-output-bridge': {
    declaration: 'libs/core/media/camera-output-bridge.ts',
    consumers: ['libs/actuators/voice-actuator/src/voice-media-output-helpers.ts'],
  },
  'video-filter-provider': {
    declaration: 'libs/shared-video/src/video-filter.ts',
    consumers: ['scripts/video/video_filter.ts'],
  },
  'cli-provider-bundle': {
    declaration: 'libs/core/provider/cli-provider-bundle.ts',
    consumers: [
      'libs/core/reasoning/reasoning-cli-provider.ts',
      'libs/core/reasoning/reasoning-bootstrap.ts',
    ],
  },
  'voice.audio-playback': {
    declaration: 'libs/core/voice/audio-playback.ts',
    consumers: ['libs/core/voice/audio-playback.ts'],
  },
  'provider-backend-constructor': {
    declaration: 'libs/core/provider/provider-backend-resolver.ts',
    consumers: ['libs/core/provider/provider-backend-resolver.ts'],
  },
  'provider-transport': {
    declaration: 'libs/core/provider/provider-transport.ts',
    consumers: [
      'libs/core/provider/loopback-transport.ts',
      'libs/core/provider/remote-provider-facade.ts',
    ],
  },
  'actuator.capability-probe': {
    declaration: 'libs/core/actuator/actuator-capability.ts',
    consumers: ['libs/core/actuator/actuator-capability.ts'],
    purpose:
      'Runtime capability probes that turn actuator manifest declarations into live usability detection.',
  },
  'actuator-forwarding-port': {
    declaration: 'libs/core/actuator/actuator-forwarding-port.ts',
    consumers: ['libs/actuators/wisdom-actuator/src/compatibility/cross-actuator-forwarders.ts'],
    purpose: 'Cross-actuator task forwarding behind a receipt contract.',
  },
  'agent-execution-port': {
    declaration: 'libs/core/agent/agent-execution-port.ts',
    consumers: ['libs/actuators/agent-actuator/src/agent-actuator-helpers.ts'],
    purpose: 'Spawns and supervises agent executions behind the agent-execution port.',
  },
  'agent-runtime-ensurer': {
    declaration: 'libs/core/agent/agent-runtime-port.ts',
    consumers: ['libs/core/agent/agent-runtime-supervisor.ts'],
    purpose: 'Ensures an agent runtime process exists and returns its handle.',
  },
  'agent-pane-runtime-bridge': {
    declaration: 'libs/core/agent/agent-pane-runtime-bridge.ts',
    consumers: ['libs/core/agent/agent-lifecycle.ts', 'libs/core/mesh/a2a-bridge.ts'],
  },
  'agent-exec-adapter-bridge': {
    declaration: 'libs/core/agent/agent-exec-adapter-bridge.ts',
    consumers: ['libs/core/agent/agent-lifecycle.ts'],
  },
  'audio-bus-bridge': {
    declaration: 'libs/core/voice/audio-bus-bridge.ts',
    consumers: [
      'libs/core/voice/audio-bus-resolver.ts',
      'libs/actuators/voice-actuator/src/voice-action-helpers.ts',
    ],
  },
  'authn-principal-resolver': {
    declaration: 'libs/core/authn/authn-principal-resolver.ts',
    consumers: [
      'libs/core/surface/surface-authn.ts',
      'libs/core/surface/oidc-browser-login.ts',
      'libs/core/organization/company-setup-workflow.ts',
    ],
  },
  'authz-policy-engine': {
    declaration: 'libs/core/governance/authz-policy-engine.ts',
    consumers: [
      'libs/core/governance/authz-providers.ts',
      'libs/core/surface/surface-authorization.ts',
      'libs/core/agent/agent-execution-context.ts',
    ],
  },
  'ocr-provider': {
    declaration: 'libs/core/ocr/provider-registry.ts',
    consumers: ['libs/core/ocr/router.ts', 'libs/core/ocr-bridge.ts'],
    purpose: 'OCR backends (text extraction from images and scans).',
  },
  'public-ingress-provider': {
    declaration: 'libs/core/ingress/public-ingress-seam.ts',
    consumers: [
      'libs/core/ingress/public-ingress-provider-registry.ts',
      'libs/core/ingress/public-ingress-service.ts',
    ],
  },
  'image-generation-provider': {
    declaration: 'libs/shared-media/src/image-generation/provider-registry.ts',
    consumers: [
      'libs/shared-media/src/image-generation/router.ts',
      'libs/shared-media/src/image-generation-bridge.ts',
    ],
    purpose: 'Image-generation backends behind a provider registry (local and cloud).',
  },
  'music-generation-provider': {
    declaration: 'libs/shared-media/src/music-generation/provider-registry.ts',
    consumers: [
      'libs/shared-media/src/music-generation/router.ts',
      'libs/shared-media/src/music-generation-bridge.ts',
    ],
    purpose: 'Music-generation backends behind a provider registry.',
  },
  'video-generation-provider-adapter': {
    declaration: 'libs/shared-media/src/video-generation/provider-registry.ts',
    consumers: [
      'libs/shared-media/src/video-generation/builtin-adapters.ts',
      'libs/shared-media/src/video-generation/provider.ts',
      'libs/actuators/media-generation-actuator/src/video-generation-provider.ts',
    ],
  },
  'risky-approval-override': {
    declaration: 'libs/core/governance/risky-op-approval-port.ts',
    consumers: ['libs/core/governance/risky-op-approval-port.ts'],
  },
  'scenario-op-override': {
    declaration: 'libs/core/actuator/actuator-op-registry.ts',
    consumers: [
      'libs/core/actuator/actuator-op-registry.ts',
      'scripts/pipeline/pipeline-execution-part-control.ts',
    ],
  },
  'virtual-camera-capture': {
    declaration: 'libs/core/virtual/virtual-camera-bridge.ts',
    consumers: ['libs/core/virtual/virtual-camera-bridge.ts'],
  },
  'calendar-provider': {
    declaration: 'libs/core/meeting/calendar-provider-bridge.ts',
    consumers: ['libs/core/meeting/calendar-workflow.ts'],
  },
  'browser-automation-runtime': {
    declaration: 'libs/shared-vision/src/browser-automation-runtime-bridge.ts',
    consumers: ['libs/actuators/browser-actuator/src/browser-runtime-helpers.ts'],
  },
  'web-search-runtime': {
    declaration: 'libs/core/search/web-search-runtime-bridge.ts',
    consumers: ['libs/actuators/search-actuator/src/search-helpers.ts'],
  },
  'audit-forwarder': {
    declaration: 'libs/core/governance/audit-forwarder.ts',
    consumers: ['libs/core/governance/audit-chain.ts'],
  },
  'deployment-adapter': {
    declaration: 'libs/core/actuator/deployment-adapter.ts',
    consumers: ['libs/actuators/deployment-actuator/src/deployment-actuator-helpers.ts'],
  },
  'embedding-backend': {
    declaration: 'libs/core/reasoning/embedding-backend.ts',
    consumers: ['libs/core/knowledge/knowledge-index.ts'],
  },
  'knowledge-adapter': {
    declaration: 'libs/core/knowledge/knowledge-adapter.ts',
    consumers: ['libs/core/knowledge/knowledge-adapter.ts'],
  },
  'identity-context-resolver': {
    declaration: 'libs/core/identity-context-bridge.ts',
    consumers: ['libs/core/authority.ts', 'libs/core/tier-guard.ts'],
    purpose: 'Resolves the acting identity / viewer context for authority checks.',
  },
  'email-account-provider': {
    declaration: 'libs/core/integrations/email-account-catalog.ts',
    consumers: ['libs/core/actuator/adapter-default-selection.ts', 'scripts/email-workflow.ts'],
  },
  'environment.capability-probe': {
    declaration: 'libs/core/daemon/environment-capability.ts',
    consumers: ['libs/core/daemon/environment-capability.ts'],
  },
  'intent-extractor': {
    declaration: 'libs/core/intent/intent-extractor.ts',
    consumers: [
      'libs/core/mission/mission-orchestration-worker.ts',
      'libs/core/reasoning/reasoning-bootstrap.ts',
    ],
  },
  'judgment-backend': {
    declaration: 'libs/core/reasoning/judgment-backend.ts',
    consumers: ['libs/core/organization/organization-operating-model-persistence.ts'],
  },
  'meeting-join-driver': {
    declaration: 'libs/core/meeting/meeting-join-driver.ts',
    consumers: ['libs/core/meeting/in-room-meeting-driver.ts'],
  },
  'mission-worker-core-dispatcher': {
    declaration: 'libs/core/mission/mission-orchestration-worker-dispatch-port.ts',
    consumers: ['libs/core/mission/mission-orchestration-worker-part-core.ts'],
  },
  'provider-health-resolver': {
    declaration: 'libs/core/provider/provider-health-view.ts',
    consumers: ['libs/core/provider/provider-health-registry.ts'],
  },
  'reasoning-backend': {
    declaration: 'libs/core/reasoning/reasoning-backend.ts',
    consumers: ['libs/core/reasoning/reasoning-bootstrap.ts'],
  },
  'risky-approval-handler': {
    declaration: 'libs/core/governance/risky-op-approval-port.ts',
    consumers: ['libs/core/governance/risky-op-registry.ts', 'libs/core/mesh/acp-mediator.ts'],
  },
  'secret-provider': {
    declaration: 'libs/core/secret/provider-registry.ts',
    consumers: ['libs/core/secret/secret-bridge.ts'],
  },
  'secret-resolver': {
    declaration: 'libs/core/secret/secret-resolver.ts',
    consumers: ['libs/core/service/service-secret-resolver.ts'],
  },
  // storage-backend lives in @agent/kernel as a Map registry (not createSeam);
  // it is intentionally absent from coreSeamCatalog / SEAM_ROLES.
  'lease-backend': {
    declaration: 'libs/core/lease/lease-backend.ts',
    consumers: [
      'libs/core/lease/writer-lease.ts',
      'libs/core/lease/local-lease-backend.ts',
      'libs/core/lease/memory-lease-backend.ts',
      'libs/core/lease/kv-lease-backend.stub.ts',
    ],
  },
  'event-bus': {
    declaration: 'libs/core/event/event-bus.ts',
    consumers: ['libs/core/event/local-event-bus.ts', 'libs/core/event/memory-event-bus.ts'],
  },
  'runtime-readiness-check': {
    declaration: 'libs/core/daemon/runtime-readiness.ts',
    consumers: ['presence/displays/concierge/src/app/api/readyz/route.ts'],
  },
  'trace-exporter': {
    declaration: 'libs/core/analysis/trace-exporter.ts',
    consumers: ['libs/core/analysis/trace.ts'],
  },
  'vcs-backend': {
    declaration: 'libs/core/vcs/vcs-backend.ts',
    consumers: [
      'libs/core/vcs/git.ts',
      'libs/core/vcs/local-git-backend.ts',
      'libs/core/vcs/memory-vcs-backend.ts',
    ],
  },
  'vcs-host': {
    declaration: 'libs/core/vcs/vcs-host.ts',
    consumers: [
      'libs/core/vcs/vcs-host-verbs.ts',
      'libs/core/vcs/gh-cli-host-provider.ts',
      'libs/core/vcs/github-rest-host-provider.ts',
      'libs/core/vcs/memory-vcs-host-provider.ts',
    ],
  },
  'structured-runner': {
    declaration: 'libs/core/mission/mission-llm.ts',
    consumers: ['libs/core/mission/mission-llm.ts'],
  },
  'super-nerve-executor': {
    declaration: 'libs/core/pipeline/super-nerve-execution-port.ts',
    consumers: ['libs/actuators/orchestrator-actuator/src/super-nerve/index.ts'],
    purpose: 'Executes super-nerve orchestration plans (the pipeline executor port).',
  },
  'surface-provider': {
    declaration: 'libs/core/surface/surface-interaction-model.ts',
    consumers: ['libs/core/surface/surface-interaction-model.ts'],
  },
  'task-intent-builder': {
    declaration: 'libs/core/task/task-session.ts',
    consumers: ['libs/core/task/task-session.ts'],
  },
  'speech-to-text-bridge': {
    declaration: 'libs/core/voice/speech-to-text-bridge.ts',
    consumers: ['libs/actuators/voice-actuator/src/index.ts'],
  },
  'streaming-stt-bridge': {
    declaration: 'libs/core/voice/streaming-stt-bridge.ts',
    consumers: ['libs/actuators/voice-actuator/src/index.ts'],
  },
  'streaming-tts-bridge': {
    declaration: 'libs/core/voice/streaming-tts-bridge.ts',
    consumers: ['libs/core/voice/streaming-tts-bridge.ts'],
  },
  'ui-element-detector': {
    declaration: 'libs/core/surface/ui-element-detector.ts',
    consumers: ['libs/actuators/vision-actuator/src/mark-elements.ts'],
  },
  'voice-bridge': {
    declaration: 'libs/core/voice/voice-bridge.ts',
    consumers: ['libs/actuators/meeting-actuator/src/meeting-intelligence-ops.ts'],
  },
  'voice.vad-backend': {
    declaration: 'libs/core/voice/vad-registry.ts',
    consumers: [
      'libs/shared-voice/src/ten-vad-bridge.ts',
      'libs/shared-voice/src/silero-vad-bridge.ts',
    ],
  },
  'build.readiness-inspector': {
    declaration: 'libs/core/harnessing/build-readiness.ts',
    consumers: [
      'libs/core/daemon/environment-capability-probes.ts',
      'scripts/baseline_build_readiness.ts',
    ],
  },
};

const OUTPUT_PATH = pathResolver.rootResolve('docs/developer/CAPABILITY_SEAMS.md');
const INDEX_OUTPUT_PATH = pathResolver.rootResolve('docs/developer/SEAM_INDEX.md');
const SELECTION_POLICY_DIR = 'knowledge/product/governance/seam-provider-selection';

/**
 * The first sentence of a declaration file's first doc comment — the seam's
 * purpose when no explicit `purpose` overrides it. Module docs usually lead
 * the file or follow its imports, so the first `/** ... *\/` block is the
 * module description. Returns undefined for a file with no doc comment, so
 * the completeness rule can demand one.
 */
function leadingDocFirstSentence(relativePath: string): string | undefined {
  const text = source(relativePath);
  const match = text.match(/\/\*\*([\s\S]*?)\*\//u);
  if (!match) return undefined;
  const body = match[1]
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/u, '').trim())
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const sentenceEnd = body.search(/[.!?]\s/u);
  const first = (sentenceEnd >= 0 ? body.slice(0, sentenceEnd + 1) : body).trim();
  return first.length > 0 ? first : undefined;
}

/** Provider-selection policy file governing a seam's choice, when declared. */
function selectionPolicyPath(seamKey: string): string | undefined {
  const rel = `${SELECTION_POLICY_DIR}/${seamKey}.json`;
  return safeExistsSync(pathResolver.rootResolve(rel)) ? rel : undefined;
}

/**
 * Extension-point stability for the index: explicit when declared, `beta`
 * for named seams (multi-provider extension points by definition), else
 * `internal`.
 */
function seamStability(role: SeamRoleEntry, multiplicity: string): SeamStability {
  return role.stability ?? (multiplicity === 'named' ? 'beta' : 'internal');
}

/** Purpose line for the index: explicit override, else the declaration's doc. */
function seamPurpose(role: SeamRoleEntry): string | undefined {
  return role.purpose ?? leadingDocFirstSentence(role.declaration);
}

export function readCapabilitySeamsTextFile(filePath: string): string {
  if (!safeExistsSync(filePath) || !safeLstat(filePath).isFile()) {
    throw new Error(`${filePath} must be a regular file`);
  }
  return readTextFile(filePath);
}

function source(relativePath: string): string {
  return readCapabilitySeamsTextFile(pathResolver.rootResolve(relativePath));
}

function validateRoles(bindings: ReturnType<typeof loadCoreSeamBindings>): string[] {
  const findings: string[] = [];
  const bindingKeys = new Set(bindings.map((binding) => binding.key));
  for (const binding of bindings) {
    const role = SEAM_ROLES[binding.key];
    if (!role) {
      findings.push(`${binding.key}: no declaration/consumer role entry`);
      continue;
    }
    const declarationSource = source(role.declaration);
    if (
      !declarationSource.includes('createSeam') &&
      !declarationSource.includes('defineSeam') &&
      !declarationSource.includes('createProviderRegistry')
    ) {
      findings.push(`${binding.key}: declaration has no createSeam call (${role.declaration})`);
    }
    if (role.consumers.length === 0) findings.push(`${binding.key}: consumer list is empty`);
    for (const consumer of role.consumers) {
      if (!safeExistsSync(pathResolver.rootResolve(consumer))) {
        findings.push(`${binding.key}: consumer file is missing (${consumer})`);
      }
    }
    if (!seamPurpose(role)) {
      findings.push(
        `${binding.key}: no purpose — add purpose: to its SEAM_ROLES entry or a leading doc comment to ${role.declaration}`
      );
    }
    if (role.stability && !['stable', 'beta', 'internal'].includes(role.stability)) {
      findings.push(`${binding.key}: stability must be stable | beta | internal`);
    }
  }
  for (const key of Object.keys(SEAM_ROLES)) {
    if (!bindingKeys.has(key))
      findings.push(`${key}: role entry has no runtime seam catalog entry`);
  }
  return findings;
}

function esc(value: string): string {
  return value.replaceAll('`', '\\`').replaceAll('|', '\\|');
}

function render(bindings: ReturnType<typeof loadCoreSeamBindings>): string {
  const lines = [
    '# Capability seam bindings',
    '',
    '> Generated by `pnpm kyberion generate capability-seams`. Do not edit manually.',
    '',
    'This graph is the DH-07 backstop for the seams currently migrated to `defineSeam`.',
    'The absence of a provider in this snapshot is valid for optional/runtime-probed seams;',
    'the declaration and consumer roles must still be present.',
    '',
    '```mermaid',
    'flowchart LR',
  ];
  for (const binding of bindings) {
    const role = SEAM_ROLES[binding.key];
    const seamId = `seam_${binding.key.replace(/[^A-Za-z0-9_]/gu, '_')}`;
    lines.push(`  ${seamId}["${binding.key}\\n${binding.multiplicity}"]`);
    lines.push(`  declaration_${seamId}["declaration\\n${role.declaration}"] --> ${seamId}`);
    for (const consumer of role.consumers) {
      const consumerId = `consumer_${seamId}_${Math.abs(hash(consumer))}`;
      lines.push(`  ${seamId} --> ${consumerId}["consumer\\n${consumer}"]`);
    }
    for (const provider of binding.providers) {
      const providerId = `provider_${seamId}_${Math.abs(hash(provider.id))}`;
      lines.push(`  ${providerId}["provider\\n${provider.id}"] --> ${seamId}`);
    }
  }
  lines.push(
    '```',
    '',
    '## Runtime binding table',
    '',
    '| Seam | Multiplicity | Declaration | Providers | Consumers |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const binding of bindings) {
    const role = SEAM_ROLES[binding.key];
    const providers = binding.providers.length
      ? binding.providers
          .map((provider) => `${provider.id} (${provider.metadata.provenance})`)
          .join('<br>')
      : 'none observed';
    lines.push(
      `| ${esc(binding.key)} | ${binding.multiplicity} | ${role.declaration} | ${providers} | ${role.consumers.join('<br>')} |`
    );
  }
  lines.push(
    '',
    '## Completeness rule',
    '',
    '- Every catalog seam has one declaration and at least one consumer entry.',
    '- Provider provenance is emitted by the runtime catalog and is never inferred from the document.',
    ''
  );
  return lines.join('\n');
}

function hash(value: string): number {
  let result = 0;
  for (const char of value) result = (result * 31 + char.charCodeAt(0)) | 0;
  return result;
}

/**
 * The human-facing seam index — the selection guide the binding graph is
 * not. One row per seam: what it is for, its stability tier, where it is
 * declared, and which governance file selects a provider when selection is
 * policy-driven rather than first-available.
 */
function renderIndex(bindings: ReturnType<typeof loadCoreSeamBindings>): string {
  const lines = [
    '# Seam index',
    '',
    '> Generated by `pnpm kyberion generate capability-seams`. Do not edit manually —',
    '> update `SEAM_ROLES` in scripts/generate/generate_capability_seams.ts instead.',
    '',
    'The extension-point guide for "which seam carries this": every catalog seam',
    'with its purpose, stability tier, declaring module, and the governance file',
    'that selects a provider when choice is policy-driven. Stability vocabulary',
    'follows docs/developer/EXTENSION_POINTS.md §1 — `stable` needs a major bump',
    'to break, `beta` may change in a minor with a note, `internal` has no',
    'guarantee. A named seam defaults to `beta`; a sole seam to `internal`.',
    '',
    '| Seam | Stability | Purpose | Declaration | Selection policy |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const binding of bindings) {
    const role = SEAM_ROLES[binding.key];
    const purpose = seamPurpose(role) ?? '(no purpose declared)';
    const policy = selectionPolicyPath(binding.key) ?? '—';
    lines.push(
      `| ${esc(binding.key)} | ${seamStability(role, binding.multiplicity)} | ${esc(purpose)} | ${role.declaration} | ${policy} |`
    );
  }
  lines.push(
    '',
    '## How a seam gets here',
    '',
    'A new `createSeam` declaration lands in `coreSeamCatalog`; the completeness',
    'rule in the generator then requires a `SEAM_ROLES` entry naming its',
    'declaration, at least one consumer, and a purpose (explicit or the',
    "declaration file's leading doc comment). Provider selection policy lives",
    'in `knowledge/product/governance/seam-provider-selection/<seam-key>.json`',
    'and is linked automatically when the file exists.',
    ''
  );
  return lines.join('\n');
}

export function normalizeGeneratedDocument(document: string): string {
  return document
    .split('\n')
    .map((line) => {
      if (!line.trimStart().startsWith('|')) return line;
      const cells = line
        .trim()
        .split('|')
        .map((cell) => cell.trim());
      if (cells.length < 3) return line.trimEnd();
      if (cells.slice(1, -1).every((cell) => /^-+$/u.test(cell))) {
        return `| ${cells
          .slice(1, -1)
          .map(() => '---')
          .join(' | ')} |`;
      }
      return `| ${cells.slice(1, -1).join(' | ')} |`;
    })
    .join('\n');
}

export const main = defineGenerator({
  id: 'capability-seams',
  outputs: [OUTPUT_PATH, INDEX_OUTPUT_PATH],
  normalize: normalizeGeneratedDocument,
  render() {
    const bindings = loadCoreSeamBindings();
    const findings = validateRoles(bindings);
    if (findings.length > 0) {
      throw new Error(`FAILED\n${findings.map((finding) => `- ${finding}`).join('\n')}`);
    }
    return [
      { path: OUTPUT_PATH, content: render(bindings) },
      { path: INDEX_OUTPUT_PATH, content: renderIndex(bindings) },
    ];
  },
});

if (
  isDirectScript(import.meta.url, 'generate_capability_seams.ts') ||
  isDirectScript(import.meta.url, 'generate_capability_seams.js')
)
  void main();
