/** Generated public API barrel part. Keep exports in source order. */

export {
  AppleVisionOcrProvider,
  LlmApiOcrProvider,
  LocalVlmOcrProvider,
  TesseractOcrProvider,
  WindowsNativeOcrProvider,
  ocrImage,
  ocrImageWithRouter,
  AdaptivePolicyRouter as OcrAdaptivePolicyRouter,
} from './ocr-bridge.js';

export * from './contracts/ocr-types.js';

export * from './knowledge/knowledge-context.js';

export * from './knowledge/knowledge-adapter.js';

export * from './secret/secret-bridge.js';

export * from './secret/secret-types.js';

export * from './integrations/email-bridge.js';

export * from './integrations/email-types.js';

export * from './tool/tool-runtime-policy.js';

export * from './tool/tool-runtime-registry.js';
export * from './provider/provider-managed-env.js';

export * from './tool/tool-binary-resolvers.js';

export * from './service/service-runtime-policy.js';

export * from './service/service-runtime-registry.js';

export * from './service/service-pid-registry.js';

export * from './voice/voice-profile-registry.js';

export * from './design/presentation-preference-registry.js';

export * from './integrations/imessage-bridge.js';

export * from './integrations/imessage-utils.js';

export * from './integrations/bluebubbles-adapter.js';

export * from './search/history-search-index.js';

export * from './voice/voice-engine-registry.js';

export * from './media/media-backend-registry.js';

export * from './actuator/adapter-default-preferences.js';

export * from './actuator/adapter-default-selection.js';

export * from './intent/intent-execution-profile-registry.js';

export * from './voice/voice-text-chunking.js';

export * from './video/video-composition-contract.js';

export * from './video/video-content-brief-contract.js';

export * from './video/narrated-video-brief-compiler.js';

export * from './platform.js';

export { terminalBridge } from './shell/terminal-bridge.js';

export { ReflexTerminal } from './shell/reflex-terminal.js';

export type { ReflexTerminalOptions } from './shell/reflex-terminal.js';

export * from './event/sensor-engine.js';

export * from './event/sensory-memory.js';

export * from './provider/provider-capability-scanner.js';

export * from './provider/provider-capability-overview.js';

export * from './provider/provider-bridge.js';

export * from './provider/provider-permission-profiles.js';

export * from './shell/sandbox-policy.js';

export * from './tool/tool-repeat-advisor.js';

export * from './provider/claude-task-runner.js';

export * from './provider/claude-task-session-executor.js';

export * from './actuator/actuator-op-registry.js';

export * from './event/stimuli-journal.js';

// Mission Status Guard

export { isValidTransition, transitionStatus } from './mission/mission-status.js';

export type { MissionStatus } from './mission/mission-status.js';

// Gate Status Guard

// Storage Governance

export {
  scanTmp,
  rotateLogs,
  scanLegacyDataVault,
  scanServicePresetCache,
  scanRuntime,
  sweepDelegationChildren,
  runJanitor,
  runJanitorIfStale,
  readJanitorLastRunMs,
  sweepTrash,
  softDeleteToTrash,
  restoreFromTrash,
  listReviewRequiredDirs,
  scanEventStores,
  scanStorageFloors,
  listUncoveredEventStoreDirs,
  sweepAppendOnlyStores,
  DEFAULT_TMP_TTL_MS,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_TRASH_GRACE_DAYS,
  DEFAULT_ROTATE_MIN_BYTES,
  DEFAULT_COMPACT_MIN_BYTES,
  TRASH_REPO_SUBPATH,
  ARCHIVE_REPO_SUBPATH,
  COMPACTION_ARCHIVE_REPO_SUBPATH,
} from './storage/storage-janitor.js';

export type {
  JanitorReport,
  ScanTmpResult,
  RotateLogsResult,
  ScanRuntimeResult,
  SweepTrashResult,
  SweepDelegationChildrenOptions,
  SweepDelegationChildrenResult,
  SweepAppendOnlyStoresResult,
} from './storage/storage-janitor.js';

// Autonomous ops loop stage 1+2: anomaly probe -> findings + work items.
export {
  runOpsHealthProbe,
  probeStoreOvergrowth,
  probeAlertDominance,
  probeUncoveredStores,
  OPS_FINDINGS_PATH,
  OPS_ALERTS_PATH,
} from './daemon/ops-health-probe.js';
export type {
  OpsFinding,
  OpsHealthProbeDeps,
  OpsHealthProbeResult,
} from './daemon/ops-health-probe.js';

// Scope-linked GC & offboarding (AL-04)

export {
  gcMissionRuntimeResidue,
  offboardScope,
  collectScopeTargets,
  verifyScopeOffboarded,
  OFFBOARDING_EXPORT_SUBDIR,
  INGEST_CURSORS_REPO_SUBPATH,
  INGEST_DEDUP_REGISTRY_REPO_PATH,
} from './storage/scope-offboarding.js';

export type {
  GcMissionRuntimeResidueResult,
  MissionResidueCandidate,
  MissionResidueProbe,
  OffboardApproval,
  OffboardDedupRegistryResult,
  OffboardScopeInput,
  PhysicalNamespaceFilter,
  OffboardScopeResult,
  OffboardScopeType,
  OffboardTarget,
  OffboardTargetKind,
  OffboardVerification,
} from './storage/scope-offboarding.js';

// Delegation Concurrency & Wall-Clock Budget (XP-06)

export {
  withDelegationSlot,
  getDelegationConcurrencyStats,
  withWallClockBudget,
  DelegationWallClockExceededError,
  terminateAllActiveDelegationChildren,
  wireDelegationKillSwitchIntegration,
  peekPersistedDelegationChildrenRegistry,
  getRecordedDelegationTimeouts,
  UNKNOWN_DELEGATION_PROVIDER,
  DELEGATION_CHILDREN_REGISTRY_SUBPATH,
} from './mission/delegation-concurrency.js';

export {
  startDelegatedTaskTrace,
  completeDelegatedTaskTrace,
  cancelDelegatedTaskTrace,
  claimDelegatedTaskActivation,
  enqueueDelegatedTaskInbox,
  consumeDelegatedTaskInbox,
  hasPendingDelegatedTaskInbox,
  recordDelegatedTaskActivationFailure,
  recordDelegatedTaskActivationCompletion,
  createDelegationHandle,
  buildDelegatedTaskWorkerProcessSpec,
  loadDelegatedTaskRecord,
  listActiveDelegatedTaskRecords,
  resumeDelegatedTask,
  registerDelegatedTaskWorker,
  spawnDelegatedTaskWorkerProcess,
  wakeDelegatedTaskWorker,
} from './workforce/delegated-task-observability.js';

export type {
  DelegatedTaskTrace,
  DelegatedTaskRecord,
  DelegatedTaskReport,
  DelegatedTaskSettlement,
  DelegatedTaskActivationFailure,
  DelegatedTaskInboxInput,
  DelegatedTaskWorkerWake,
  DelegatedTaskWorkerHandler,
  DelegatedTaskWorkerProcessSpec,
  DelegationHandle,
  DelegatedTaskOutcome,
} from './workforce/delegated-task-observability.js';
export * from './workforce/delegation-result.js';
export * from './workforce/delegation-idempotency.js';

export type {
  DelegationSlotOptions,
  DelegationConcurrencyStats,
  DelegationConcurrencySlotStats,
  DelegationChildHandle,
  DelegationChildRecord,
  WithWallClockBudgetOptions,
  DelegationTimeoutRecord,
} from './mission/delegation-concurrency.js';

// Service-preset TTL cache (cache floor, tier/tenant-partitioned)

export {
  fetchWithServicePresetCache,
  getServicePresetCacheEntry,
  invalidateServicePresetCacheEntry,
  loadServicePresetCacheEntryAtPath,
  servicePresetCachePartitionRoot,
  servicePresetCacheProjectRoot,
  servicePresetCacheProjectSegment,
} from './storage/service-preset-cache.js';

export type {
  ServicePresetCacheEntry,
  ServicePresetCacheScope,
  FetchWithServicePresetCacheResult,
} from './storage/service-preset-cache.js';

// Process Logger (file-backed logger for long-running daemons)

export {
  createProcessLogger,
  resetProcessLoggerRegistry,
  ProcessLogger,
} from './daemon/process-logger.js';

export type {
  ProcessLogEntry,
  ProcessLogLevel,
  ProcessLoggerOptions,
} from './daemon/process-logger.js';

// Service Engine (vault-cached variant)

export type { ServicePresetCacheOptions } from './service/service-engine.js';

export { executeServicePresetCached } from './service/service-engine.js';

// Path helpers (log sub-directories)

export {
  sharedLogsAudit,
  sharedLogsProcess,
  sharedLogsSurfaces,
  sharedLogsTraces,
  missionAuditDir,
} from './path-resolver.js';

// A2UI Protocol

export * from './surface/a2ui.js';
export * from './surface/a2ui-catalog.js';

export * from './surface/headless-surface-contract.js';
export * from './surface/surface-authorization.js';

// PTY Engine (Logical Kernel)

export * from './shell/pty-engine.js';

export * from './shell/terminal-keys.js';

export * from './mesh/acp-mediator.js';

export * from './provider/copilot-acp-reasoning-backend.js';

export * from './provider/cursor-cli-reasoning-backend.js';

export * from './provider/cursor-cli-session-adapter.js';

export * from './provider/opencode-cli-reasoning-backend.js';

export * from './agent/agent-adapter.js';

// Agent Registry & Lifecycle

export * from './agent/agent-registry.js';

export * from './agent/agent-lifecycle.js';

export * from './agent/agent-pane-runtime-bridge.js';

export * from './agent/agent-exec-adapter-bridge.js';

export * from './voice/audio-bus-bridge.js';

export * from './meeting/calendar-provider-bridge.js';

export * from './temporal/temporal-context.js';

export * from './meeting/calendar-slot-planner.js';

export * from './mesh/a2a-bridge.js';

export * from './mesh/a2a-conversation-store.js';

export * from './agent/agent-manifest.js';

export * from './provider/provider-discovery.js';

export * from './reasoning/reasoning-endpoint-discovery.js';

export * from './provider/provider-capability-registry.js';

export * from './provider/provider-egress-gate.js';

// Information-asset scope P1: custody owner + system/person provider attestations.
export * from './contracts/custody-owner.js';
export * from './provider/custody-provider-attestation-store.js';
export * from './provider/custody-provider-attestation-governance.js';

export * from './provider/provider-backend-resolver.js'; // XP-07 close-out: real per-provider backend resolver

export * from './provider/best-of-providers.js'; // XP-07: model-diverse best-of-N delegation

export * from './agent/agent-provider-resolution.js';

export * from './provider/provider-health-registry.js';

export * from './provider/capability-broker.js';

export * from './tool/runtime-supervisor.js';

export * from './surface/surface-runtime.js';

export * from './organization/organization-profile.js';

export * from './organization/organization-operating-model.js';

export * from './workforce/artifact-store.js';
export { discardScratchWorkspace } from './workforce/scratch-promotion.js';
