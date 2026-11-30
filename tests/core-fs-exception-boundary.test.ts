import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { safeReadFile } from '@agent/core/secure-io';
import { getAllFiles } from '@agent/core/fs-utils';

const rootDir = process.cwd();
const allowedCoreFsImports = [
  'libs/core/meeting/action-item-store.test.ts',
  'libs/core/governance/approval-rejection-reason.test.ts',
  'libs/core/governance/approval-session-runtime.test.ts',
  'libs/core/reasoning/reasoning-backend.failover-events.test.ts',
  'libs/core/reasoning/reasoning-degradation.test.ts',
  'libs/core/reasoning/reasoning-failover.test.ts',
  'libs/core/daemon/reconcile-ops.test.ts',
  'libs/core/workforce/review-reentry.test.ts',
  'libs/core/governance/audit-chain-store-bounds.test.ts',
  'libs/core/governance/audit-chain-tenant.test.ts',
  // Manifest gate: validates plugin manifests' authorizations blocks against the schema.
  'libs/core/governance/authorization-overlay.test.ts',
  // Mock-loader fixtures that read tmp-dir JSON outside the project root (secure-io denies it).
  'libs/core/governance/policy-engine.test.ts',
  'libs/core/pipeline/recovery-policy.test.ts',
  'libs/core/browser/browser-extension-bridge.test.ts',
  'libs/core/browser/chrome-extension-meeting-driver.test.ts',
  // TR-01: hermetic KYBERION_ROOT with a personal-tier registry fixture.
  'libs/core/testing/chronos-token-registry-reader.test.ts',
  'libs/core/agent/cli-subagent-team.e2e.test.ts',
  'libs/core/storage/service-preset-cache.test.ts',
  'libs/core/design/creative-design-resolver.test.ts',
  'libs/core/design/semantic-design-tokens.test.ts',
  'libs/core/mission/delegation-concurrency.test.ts',
  'libs/core/task/deliverable-inbox.test.ts',
  'libs/core/surface/operator-home-summary.test.ts',
  'libs/core/surface/operator-notifications.test.ts',
  'libs/core/mission/mission-retrospective.test.ts',
  // Writes mission fixtures via raw fs because the whole point is that a
  // tenant-bound process may not touch another tenant's partition.
  'libs/core/mission/mission-tier-scan.test.ts',
  'libs/core/mission/mission-hygiene.test.ts',
  'libs/core/mission/mission-lifecycle-service.test.ts',
  'libs/core/pipeline/pipeline-scheduler.test.ts',
  'libs/core/daemon/environment-capability.test.ts',
  // Source-scanning gate: enumerates admission call sites across libs/core+scripts.
  'libs/core/foundation/authorization-registry.test.ts',
  'libs/core/fs-primitives.ts',
  // Private host caches (ts-loader transpile cache, STT discovery): they decide what
  // gets executed, so they live in node_modules/.cache/, which secure-io refuses to
  // every persona by design; owner/mode-checked raw fs on those directories only.
  'libs/core/private-host-cache.mjs',
  // Plants and inspects that private cache to prove a planted entry is never run.
  'libs/core/voice/local-stt-discovery.cache.test.ts',
  'libs/core/knowledge/heuristic-feedback.test.ts',
  'libs/core/intent/intent-handoff.test.ts',
  'libs/core/storage/jsonl-tail.test.ts',
  'libs/core/governance/ledger.test.ts',
  'libs/core/meeting/meeting-participation-coordinator.test.ts',
  'libs/core/analysis/metrics.test.ts',
  'libs/core/mission/mission-evidence-doc.test.ts',
  // AL-02 hermetic scoped-artifact tests: raw fs to seed/inspect a temp KYBERION_ROOT.
  'libs/core/workforce/artifact-store.test.ts',
  // Hermetic mission→project promotion / org digest artifact tests (temp KYBERION_ROOT).
  'libs/core/mission/mission-artifact-promotion.test.ts',
  // Hermetic owner-scope resolution tests (temp KYBERION_ROOT).
  'libs/core/governance/owner-scope.test.ts',
  'libs/core/mission/mission-seal.test.ts',
  // D9: hermetic temp KYBERION_ROOT; raw fs seeds and inspects the fixture ledgers.
  'libs/core/mission/mission-ledger-tenant-scope.test.ts',
  'libs/core/workforce/output-artifacts.test.ts',
  // Linked-worktree fixture: builds synthetic .git/commondir entries so the
  // authority-store primary-root remap can be exercised hermetically.
  'libs/core/path-resolver/path-resolver-authority-store.test.ts',
  // AL-01 hermetic purge test: raw fs to seed/inspect a temp KYBERION_ROOT.
  'libs/core/mission/mission-maintenance.purge.test.ts',
  // AL-03 hermetic closure test: raw fs to seed/inspect a temp KYBERION_ROOT.
  'libs/core/mission/mission-artifact-closure.test.ts',
  // Hermetic publish-artifact test: raw fs to seed/inspect a temp KYBERION_ROOT.
  'libs/core/mission/mission-artifact-publish.test.ts',
  // The probe child fixture uses Node filesystem calls to test runtime permission denial.
  'libs/core/harnessing/recursive-session.test.ts',
  // AL-04 / NI-05 hermetic tests: raw fs to seed/inspect a temp repo root
  // (scope trees, trash, identity ledger) — secure-io is the module under
  // test's own seam, so the fixtures must bypass it.
  'libs/core/storage/scope-offboarding.test.ts',
  'libs/core/agent/nhi-lifecycle-governance.test.ts',
  // Vision attachment tests plant a real PNG fixture under active/shared/tmp/
  // so the governed path/signature validators run against real disk bytes;
  // raw fs is the honest fixture seam for those test files.
  'libs/core/provider/opencode-cli-reasoning-backend.test.ts',
  'libs/core/mission/mission-phase-exit-gates.test.ts',
  'libs/core/daemon/process-logger.test.ts',
  'libs/core/knowledge/promoted-memory.test.ts',
  'libs/core/voice/python-voice-bridge.test.ts',
  'libs/core/organization/relationship-graph-store.test.ts',
  'libs/core/repository-path-boundary.mjs',
  'libs/core/mission/requirements-draft-store.test.ts',
  'libs/core/mission/sdlc-artifact-store.test.ts',
  // Fixture setup needs raw fs to create symlinks and verify 0600/0700 modes.
  'libs/core/secret/secret-bridge.test.ts',
  'libs/core/secure-io/secure-io.branch.test.ts',
  // Mock native rm only to prove broad scratch deletion never reaches the OS.
  'libs/core/secure-io/secure-io-scratch-root.test.ts',
  // Fault-inject native open/readlink/stat; fixture I/O remains secure-io.
  'libs/core/secure-io/secure-io.metadata-fd.test.ts',
  // secure-io's permission guards (literal + canonical symlink checks), split
  // out of secure-io.ts for size; part of the same governed I/O boundary.
  'libs/core/secure-io-path-guard.ts',
  // Plant links with raw node:fs to model links created outside secure-io.
  'libs/core/secure-io/secure-io.symlink-canonical.test.ts',
  'libs/core/secure-io/secure-io.symlink-root-alias.test.ts',
  'libs/core/secure-io/secure-io.test.ts',
  'libs/core/secure-io.ts',
  'libs/core/secure-io/security-boundary.contract.test.ts',
  'libs/core/voice/speech-to-text-bridge.test.ts',
  'libs/core/actuator/actuator-capability.test.ts',
  'libs/core/knowledge/feedback-loop.test.ts',
  'libs/core/knowledge/knowledge-cache-budget.test.ts',
  'libs/core/knowledge/knowledge-index.test.ts',
  'libs/core/media/native-pptx-engine/__tests__/pptx-engine.test.ts',
  'libs/core/media/native-pptx-engine/__tests__/pptx-filter-slides.test.ts',
  'libs/core/pfc/PfcController.test.ts',
  'libs/core/pfc/SovereignSentinel.test.ts',
  'libs/core/pipeline/pipeline-engine.test.ts',
  'libs/core/pipeline/pipeline-fragments-catalog.test.ts',
  'libs/core/pipeline/pipeline-preview.test.ts',
  // Catalog fixture injection falls back to the committed file for this readiness test.
  'libs/core/service/service-connection-readiness.test.ts',
  // SB-01: hermetic KYBERION_ROOT with a stimuli journal fixture.
  'libs/core/event/stimuli-journal-rotation-role.test.ts',
  'libs/core/storage/storage-janitor.test.ts',
  // AL-01 catalog loader test: raw fs for temp catalog fixtures.
  'libs/core/storage/storage-retention-catalog.test.ts',
  'libs/core/organization/tenant-registry.test.ts',
  'libs/core/tier-guard/tier-guard-tenant.test.ts',
  'libs/core/governance/trust-engine.test.ts',
  'libs/core/foundation/validators.test.ts',
  'libs/core/workforce/worker-event-stream.test.ts',
  // Symlink/directory boundary probe fixtures: raw fs (mkdir/symlink/unlink/rm) to
  // construct a path that secure-io must reject as a traversal or type mismatch —
  // the negative case can't be exercised through the safe* API it is asserting against.
  'libs/core/agent/agent-activity-board.test.ts',
  'libs/core/agent/agent-input-queue.test.ts',
  'libs/core/agent/agent-manifest.test.ts',
  'libs/core/workforce/artifact-bundle.test.ts',
  'libs/core/workforce/artifact-review.test.ts',
  'libs/core/workforce/background-review-patch.test.ts',
  'libs/core/browser/browser-extension-bridge.observation-boundary.test.ts',
  'libs/core/organization/customer-channel-binding.test.ts',
  'libs/core/search/history-search-index.test.ts',
  'libs/core/intent/intent-reconciliation.test.ts',
  'libs/core/intent/intent-track-resolver.test.ts',
  'libs/core/mission/mission-context-pack.test.ts',
  'libs/core/mission/mission-governance.test.ts',
  'libs/core/mission/mission-orchestration-events.test.ts',
  'libs/core/mission/mission-orchestration-progress.test.ts',
  'libs/core/reasoning/model-registry-directory.test.ts',
  'libs/core/provider/openai-compatible-backend.test.ts',
  'libs/core/provider/openrouter-backend.test.ts',
  // The hostile Git-helper child sentinel intentionally uses raw fs; fixture setup uses secure-io.
  'libs/core/shell/git-probe-hardening.test.ts',
  'libs/core/knowledge/procedure-registry.test.ts',
  'libs/core/tool/runtime-health-history.test.ts',
  'libs/core/organization/tenant-design-resolver.test.ts',
  'libs/core/virtual/virtual-audio-input-recording-bridge.test.ts',
  'libs/core/virtual/virtual-audio-output-playback-bridge.test.ts',
  'libs/core/voice/voice-profile-registry.test.ts',
  'libs/core/workforce/work-graph-projection.test.ts',
  // Module-mock fixtures: these tests vi.mock (or vi.spyOn) `./secure-io.js` /
  // `node:fs` itself, or seed a real OS-tmpdir root outside the repo, so the
  // fixture setup and real-schema reads inside the mock factory must use raw
  // fs rather than the API under test / mock.
  'libs/core/agent/agent-collaboration-projection.test.ts',
  'libs/core/daemon/baseline-check-cache.test.ts',
  'libs/core/knowledge/knowledge-scope-health-history.test.ts',
  'libs/core/reasoning/model-performance-index.test.ts',
  'libs/core/knowledge/procedure-self-repair.test.ts',
  'libs/core/pipeline/promotion-candidates.test.ts',
  'libs/core/provider/provider-discovery.test.ts',
  'libs/core/provider/provider-egress-gate.test.ts',
  // Not an in-process fs import: `dist/.session-build-head` lands under
  // `.worktrees/`, which no persona allow_write pattern covers, so the
  // mission-owner-gated bootstrap emits it through a spawned node -e script —
  // the same exec channel the `git worktree` mutations use.
  'libs/core/workforce/agent-worktree.ts',
].sort((a, b) => a.localeCompare(b));

function normalize(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

describe('Core fs exception boundary', () => {
  it('keeps remaining direct fs imports in libs/core confined to the declared exception set', () => {
    const codeFiles = getAllFiles(path.join(rootDir, 'libs/core')).filter((filePath) =>
      /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(filePath)
    );
    const directFsImports = codeFiles
      .map((filePath) => normalize(path.relative(rootDir, filePath)))
      .filter((relPath) => !relPath.endsWith('.d.ts'))
      .filter((relPath) => !relPath.endsWith('.js'))
      .filter((relPath) => !relPath.endsWith('.js.map'))
      .filter((relPath) => !relPath.includes('/dist/'))
      .filter((relPath) => {
        const content = safeReadFile(path.join(rootDir, relPath), { encoding: 'utf8' }) as string;
        return /from\s+['"](?:node:)?fs['"]|require\(\s*['"](?:node:)?fs['"]\s*\)/.test(content);
      })
      .sort((a, b) => a.localeCompare(b));

    expect(directFsImports).toEqual(allowedCoreFsImports);
  });
});
