import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { safeReadFile } from '@agent/core/secure-io';
import { getAllFiles } from '@agent/core/fs-utils';

/**
 * `findMissionPath` is the strict mission lookup: an id that exists in several
 * tenants (OWNER_AMBIGUOUS) or whose directory holds a state this process may
 * not see (OWNER_NOT_VISIBLE) THROWS, because for most callers "absent" is not
 * a safe answer:
 *
 *  - lifecycle:         mutation / governance / planning / operator tooling;
 *                       a thrown, structured refusal is reported to the caller.
 *  - scope-derivation:  tier, tenant, visibility or classification is derived
 *                       from the mission; absent means a looser default, so it
 *                       must fail closed.
 *  - placement:         absent means "use another location" (or create there);
 *                       a hidden mission would end up with a second copy.
 *
 * A path where absent is a conservative no-op (optional evidence write, a
 * report row, "no mission identity" for a permission check) uses
 * `missionPathOrNull(findMissionPath, id)` from `@agent/core/mission-lookup`
 * instead and does not appear here. Adding a direct caller is a deliberate
 * choice: register it below with its category. The scan matches direct calls
 * (`findMissionPath(` / `x.findMissionPath(`); passing the function as an
 * argument, as `missionPathOrNull` callers do, is deliberately not a call.
 */
type LookupCategory = 'lifecycle' | 'scope-derivation' | 'placement';

const DIRECT_CALLERS: Record<string, LookupCategory> = {
  // lifecycle
  // Authors the exact activated mission brief and derives learning authority;
  // ambiguous/hidden owners must throw rather than select a fallback location.
  'libs/core/mission/mission-admission.ts': 'lifecycle',
  'libs/core/mission/mission-artifact-closure.ts': 'lifecycle',
  // Publish copies mission deliverables into a project; ambiguous/hidden owners must throw.
  'libs/core/mission/mission-artifact-publish.ts': 'lifecycle',
  'libs/core/mission/mission-creation.ts': 'lifecycle',
  'libs/core/mission/mission-distill.ts': 'lifecycle',
  'libs/core/mission/mission-governance.ts': 'lifecycle',
  'libs/core/mission/mission-lifecycle-completion.ts': 'lifecycle',
  'libs/core/mission/mission-lifecycle-operator-actions.ts': 'lifecycle',
  'libs/core/mission/mission-lifecycle.ts': 'lifecycle',
  'libs/core/mission/mission-maintenance.ts': 'lifecycle',
  // An approved operation must reject ambiguous/hidden mission owners before mutation.
  'libs/core/mission/mission-mutation-snapshot.ts': 'lifecycle',
  'libs/core/mission/mission-process-planning.ts': 'lifecycle',
  // Factory dispatch must reject hidden/ambiguous owners before a provider turn.
  'libs/core/mission/mission-project-delivery-dispatch.ts': 'lifecycle',
  'libs/core/mission/mission-retrospective.ts': 'lifecycle',
  'libs/core/mission/mission-runtime.ts': 'lifecycle',
  'libs/core/mission/mission-sandbox-settlement.ts': 'lifecycle',
  'libs/core/mission/mission-scope-approval.ts': 'lifecycle',
  'libs/core/mission/mission-seal.ts': 'lifecycle',
  // A prepared admission must resolve its exact Mission before activation.
  'libs/core/mission/mission-state.ts': 'lifecycle',
  'libs/core/mission/mission-task-supersede-proof.ts': 'lifecycle',
  // Human hold proofs fail closed on hidden/ambiguous missions (not approved).
  'libs/core/mission/mission-gate-hold-approval.ts': 'lifecycle',
  'libs/core/mission/mission-gate-hold-proof.ts': 'lifecycle',
  'libs/core/mission/mission-task-supersede.ts': 'lifecycle',
  'libs/core/mission/mission-triage.ts': 'lifecycle',
  'libs/core/mission/mission-work-reconciliation.ts': 'lifecycle',
  // Gate proofs must refuse hidden/ambiguous missions rather than skip evidence.
  'libs/core/mission/refactoring-evidence.ts': 'lifecycle',
  'libs/core/mission/reverse-spec-evidence.ts': 'lifecycle',
  'libs/core/mission/legacy-migration-evidence.ts': 'lifecycle',
  'libs/core/workforce/work-inventory-promotion.ts': 'lifecycle',
  'scripts/background/background_review_mission_e2e.ts': 'lifecycle',
  'scripts/backup.ts': 'lifecycle',
  'scripts/export_validation_bundle.ts': 'lifecycle',
  'scripts/mission-alignment-gate/serve-brief.ts': 'lifecycle',
  'scripts/mission/mission_alignment_decision.ts': 'lifecycle',
  // Prepared admission must fail closed on hidden/ambiguous owners, never create another mission.
  'scripts/mission/mission_admission_continuation.ts': 'lifecycle',
  'scripts/pipeline/pipeline-execution-part-results.ts': 'lifecycle',
  'scripts/pipeline/pipeline-reasoning-visibility.ts': 'lifecycle',
  // scope-derivation
  // Production approvals derive their authorization scope from canonical mission state.
  'scripts/lib/video-production-evidence.ts': 'scope-derivation',
  // Gate AI assessment binding reads canonical mission state to locate the
  // mission's evidence dir; hidden/ambiguous owners must throw, never resolve
  // to a looser location.
  'scripts/lib/gate-ai-assessment.ts': 'scope-derivation',
  // Attributes a legacy shared delegation record / notification row to its
  // mission's tenant; a hidden/ambiguous mission must leave it unattributed
  // (hidden from tenants).
  'libs/core/workforce/delegation-store-partition.ts': 'scope-derivation',
  // D8: a memory candidate's tier and tenant scope come from its mission's
  // state at capture; a hidden/ambiguous mission must throw, never queue looser.
  'libs/core/knowledge/memory-capture-scope.ts': 'scope-derivation',
  'libs/core/search/history-search-index.ts': 'scope-derivation',
  'libs/core/governance/injection-signal.ts': 'scope-derivation',
  'libs/shared-perception/src/mark-target-resolver.ts': 'scope-derivation',
  'libs/core/mesh/a2a-conversation-store.ts': 'scope-derivation',
  'libs/core/mission/mission-read-model.ts': 'scope-derivation',
  'libs/core/mission/mission-team-plan-composer.ts': 'scope-derivation',
  'libs/core/reasoning/reasoning-backend.ts': 'scope-derivation',
  'libs/core/scope-context.ts': 'scope-derivation',
  'libs/core/service/service-binding-registry.ts': 'scope-derivation',
  'libs/core/tool/runtime-scope.ts': 'scope-derivation',
  'libs/core/governance/untrusted-content.ts': 'scope-derivation',
  'libs/core/media/visual-raster.ts': 'scope-derivation',
  'presence/displays/concierge/src/app/api/ops/deliverable-preview/route.ts': 'scope-derivation',
  'presence/displays/concierge/src/lib/ops/su-surface-data.ts': 'scope-derivation',
  // The operations console inside Concierge (moved from Chronos, MSN-KYBERION-SERVER-20261104).
  'presence/displays/concierge/src/app/api/ops/deliverable-preview/route.ts': 'scope-derivation',
  'presence/displays/concierge/src/lib/ops/su-surface-data.ts': 'scope-derivation',
  // The hearing mission hand-off verifies the created mission (shared by Studio and Concierge).
  'libs/core/surface/hearing-mission-service.ts': 'scope-derivation',
  // Usage metering reads the mission's own scope fields to attribute a ledger
  // row; a hidden/ambiguous mission leaves the row unscoped, never guessed.
  'libs/core/foundation/mission-scope-env.ts': 'scope-derivation',
  // placement
  'libs/actuators/system-actuator/src/system-pipeline-core-helpers.ts': 'placement',
  'libs/actuators/vision-actuator/src/vision-scope.ts': 'placement',
  'libs/actuators/wisdom-actuator/src/wisdom-pipeline-helpers.ts': 'placement',
  'libs/core/governance/ledger.ts': 'placement',
  'libs/core/mission/mission-context-pack.ts': 'placement',
  'libs/core/mission/mission-state.ts': 'placement',
  'libs/core/mission/mission-ticket-dispatch.ts': 'placement',
  'libs/core/mission/mission-working-memory.ts': 'placement',
  'libs/core/mission/mission-workitem-dispatch.ts': 'placement',
  'libs/core/organization/organization-operation-run-recording.ts': 'placement',
  'libs/core/path-resolver.ts': 'placement',
  'libs/core/pipeline/pipeline-run-journal.ts': 'placement',
  'libs/shared-video/src/ingest/video-brief.ts': 'placement',
};

const rootDir = process.cwd();

function normalize(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

describe('Mission lookup boundary', () => {
  it('pins the direct findMissionPath callers to a registered category', () => {
    // Inspect source trees only; walking the live mission/tenant stores emits
    // authorization audit records and makes a read-only registration test mutate production state.
    const callers = ['libs', 'scripts', 'presence']
      .flatMap((directory) => getAllFiles(path.join(rootDir, directory)))
      .filter((filePath) => /\.(ts|tsx|mts|cts|js|mjs)$/.test(filePath))
      .map((filePath) => normalize(path.relative(rootDir, filePath)))
      .filter((relPath) => /^(libs|scripts|presence)\//.test(relPath))
      .filter((relPath) => !/(^|\/)(node_modules|dist|\.next)\//.test(relPath))
      .filter((relPath) => !/\.test\.[cm]?[jt]sx?$/.test(relPath))
      .filter((relPath) => {
        const content = safeReadFile(path.join(rootDir, relPath), { encoding: 'utf8' }) as string;
        return /(?<![\w$])(?:\w+\.)?findMissionPath\s*\(/.test(stripComments(content));
      })
      .sort((a, b) => a.localeCompare(b));

    expect(
      callers,
      'A new direct findMissionPath caller must be registered in DIRECT_CALLERS with its ' +
        'category (strict: throws on OWNER_AMBIGUOUS / OWNER_NOT_VISIBLE), or use ' +
        "missionPathOrNull(findMissionPath, id) from '@agent/core/mission-lookup' when absent " +
        'is a conservative no-op. Remove an entry here when its last caller goes away.'
    ).toEqual(Object.keys(DIRECT_CALLERS).sort((a, b) => a.localeCompare(b)));
  }, 60000);
});
