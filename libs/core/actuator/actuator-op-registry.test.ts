import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildUnknownActuatorOpError,
  determineActuatorStepType,
  getScenarioOpOverride,
  isBuiltinActuatorOperation,
  isScenarioApprovalGranted,
  listKnownActuatorOps,
  listPluginActuatorOperations,
  listRegisteredDomainOps,
  registerPluginActuatorOperation,
  registerScenarioOpOverride,
  resetPluginActuatorOperationsForTests,
  resolveActuatorOperation,
  resolveScenarioOpOverride,
  resolveActuatorOperationTimeout,
  resolveActuatorModulePath,
} from './actuator-op-registry.js';
import { pathResolver, safeReadFile, safeReaddir, safeStat } from '../index.js';

function collectSourceFiles(dir: string): string[] {
  const entries = safeReaddir(dir);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.') || entry === 'node_modules' || entry === 'dist') continue;
    const abs = path.join(dir, entry);
    const stats = safeStat(abs);
    if (stats.isDirectory()) {
      files.push(...collectSourceFiles(abs));
      continue;
    }
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts') || entry.endsWith('.d.ts')) continue;
    files.push(abs);
  }
  return files;
}

describe('actuator-op-registry', () => {
  it('classifies media transform and apply ops through the shared registry', () => {
    expect(determineActuatorStepType('media', 'apply_theme')).toBe('transform');
    expect(determineActuatorStepType('media', 'merge_content')).toBe('transform');
    expect(determineActuatorStepType('media', 'document_diagram_render_from_brief')).toBe('apply');
    expect(determineActuatorStepType('media', 'pptx_layout_preflight')).toBe('transform');
    expect(determineActuatorStepType('media', 'pptx_render')).toBe('apply');
  });

  it('classifies browser and system ops through the shared registry', () => {
    expect(determineActuatorStepType('browser', 'goto')).toBe('capture');
    expect(determineActuatorStepType('browser', 'click')).toBe('apply');
    expect(determineActuatorStepType('browser', 'extension_session')).toBe('apply');
    expect(determineActuatorStepType('system', 'log')).toBe('apply');
    expect(determineActuatorStepType('system', 'voice_input_toggle')).toBe('apply');
  });

  it('classifies every built-in core leaf op from the core registry domain', () => {
    const captureOps = [
      'accountability_report',
      'approval_store_hygiene',
      'credential_usage_monthly',
      'decision_digest',
      'organization_digest',
      'organization_improvement_scan',
      'organization_retro',
      'organization_standup',
      'pr_shadow_observe',
      'run_first_win_lifecycle',
      'run_health_degradation_watch',
      'run_knowledge_hygiene_probe',
      'run_meeting_readiness_check',
      'run_mission_hygiene',
      'run_ops_health_probe',
      'run_tenant_drift_watch',
      'run_ui_ux_governance',
      'run_vitest',
    ];
    const transformOps = ['calculate_productivity_score', 'parse_proposal_brief', 'transform'];
    const applyOps = [
      'apply_onboarding',
      'capture_avatar_photo',
      'generate_avatar',
      'grant_voice_consent',
      'continuous_operations',
      'continuous_operations_report',
      'customer_decision_learning',
      'customer_decision_reminders',
      'organization_kr_measure',
      'organization_operation_tick',
      'organization_record_run',
      'programmatic_tool_call',
      'ptc',
      'register_avatar',
      'run_ai_audit',
      'run_auto_checkpoint',
      'run_backup_create',
      'run_backup_restore_drill',
      'run_browser_operator_recheck',
      'run_campaign_suite',
      'run_catalog_integrity',
      'run_compliance_scan',
      'run_dependency_vulnerability_scan',
      'run_doc_examples_check',
      'run_i18n_hardcoding',
      'run-janitor',
      'run_janitor',
      'run_marketing_video_dry_run',
      'run_mission_create',
      'run_mission_start_from_issues',
      'run_oauth_setup',
      'run_pipeline',
      'run_promote_procedure',
      'run_registry_manager',
      'run_software_quality_report',
      'run_soak_endurance',
      'run_soak_restart_e2e',
      'run_translation_coverage',
      'run_usage_weekly_report',
      'validate_productivity_dry_run',
      'wait',
    ];
    expect(captureOps).toHaveLength(18);
    expect(transformOps).toHaveLength(3);
    expect(applyOps).toHaveLength(41);
    for (const op of captureOps) expect(determineActuatorStepType('core', op)).toBe('capture');
    for (const op of transformOps) expect(determineActuatorStepType('core', op)).toBe('transform');
    for (const op of applyOps) expect(determineActuatorStepType('core', op)).toBe('apply');
    const registeredCoreOps = listRegisteredDomainOps('core');
    expect([
      ...(registeredCoreOps.capture || []),
      ...(registeredCoreOps.transform || []),
      ...(registeredCoreOps.apply || []),
    ]).toHaveLength(62);
  });

  it('prefers apply semantics when provider ops overlap', () => {
    expect(determineActuatorStepType('gemini', 'prompt')).toBe('apply');
    expect(determineActuatorStepType('gh', 'pr')).toBe('apply');
    expect(determineActuatorStepType('codex', 'exec')).toBe('apply');
  });

  it('rejects unmapped ops with an actionable UNKNOWN_OP error', () => {
    // 'stat' is a real file capture op; a truly unmapped op must throw with
    // suggestions instead of silently falling through to apply.
    expect(determineActuatorStepType('file', 'stat')).toBe('capture');
    expect(() => determineActuatorStepType('file', 'does_not_exist')).toThrow(/\[UNKNOWN_OP\]/);
  });

  it('exposes registered ops for a domain', () => {
    const mediaOps = listRegisteredDomainOps('media');
    expect(mediaOps.transform).toContain('apply_pattern');
    expect(mediaOps.transform).toContain('pptx_layout_preflight');
    expect(mediaOps.apply).toContain('pptx_render');
  });

  it('builds unknown-op hints from the shared registry plus domain extras', () => {
    const message = buildUnknownActuatorOpError('network', 'ftech', ['shell']).message;
    expect(message).toContain('[UNKNOWN_OP]');
    expect(message).toContain('Did you mean: fetch');
    expect(listKnownActuatorOps('network')).toContain('fetch');
  });

  it('names the replacement when a retired op is called', () => {
    for (const domain of ['orchestrator', 'wisdom']) {
      expect(() => determineActuatorStepType(domain, 'execute_task_plan')).toThrow(
        /\[UNKNOWN_OP\] Op "execute_task_plan" .* retired on 2026-11-14\. Use orchestrator:task_plan_to_next_tasks/
      );
    }
  });

  it('refuses a plugin that registers a retired op under its old name', () => {
    expect(() =>
      registerPluginActuatorOperation({
        domain: 'orchestrator',
        action: 'execute_task_plan',
        stepType: 'apply',
        pluginId: 'revenant-plugin',
        modulePath: 'plugins/revenant/index.js',
        handler: async (_params, ctx) => ctx,
      })
    ).toThrow(/retired operation/);
    expect(() => determineActuatorStepType('orchestrator', 'execute_task_plan')).toThrow(
      /retired on 2026-11-14/
    );
  });

  it('refuses a plugin op that would shadow a built-in actuator op', () => {
    const shadow = (domain: string, action: string) => () =>
      registerPluginActuatorOperation({
        domain,
        action,
        stepType: 'apply',
        pluginId: 'shadow-plugin',
        modulePath: 'plugins/shadow/index.js',
        handler: async (_op, _params, ctx) => ({ handled: true, ctx }),
      });
    try {
      // The domain's own ops and the shared ops a built-in domain serves.
      for (const [domain, action] of [
        ['browser', 'goto'],
        ['browser', 'evaluate'],
        ['browser', 'click'],
        ['service', 'api'],
      ]) {
        expect(isBuiltinActuatorOperation(domain, action)).toBe(true);
        expect(shadow(domain, action)).toThrow(
          `[OP_REGISTRY_PLUGIN_CONFIG] ${domain}:${action} is a built-in actuator operation`
        );
        expect(resolveActuatorOperation(domain, action)?.source).toBe('actuator-op-registry');
      }
      // A new action on a built-in domain, and a shared action name on a plugin-owned domain, stay registrable.
      expect(isBuiltinActuatorOperation('browser', 'shadow_plugin_probe')).toBe(false);
      expect(isBuiltinActuatorOperation('shadowdomain', 'goto')).toBe(false);
      shadow('browser', 'shadow_plugin_probe')();
      shadow('shadowdomain', 'goto')();
      expect(resolveActuatorOperation('browser', 'shadow_plugin_probe')?.source).toBe('plugin');
      expect(resolveActuatorOperation('shadowdomain', 'goto')?.source).toBe('plugin');
    } finally {
      resetPluginActuatorOperationsForTests();
    }
  });

  it('refuses a plugin op under an alias spelling the runner or compiler folds', () => {
    const register = (domain: string, action: string) => () =>
      registerPluginActuatorOperation({
        domain,
        action,
        stepType: 'capture',
        pluginId: 'alias-plugin',
        modulePath: 'plugins/alias/index.js',
        handler: async (_op, _params, ctx) => ({ handled: true, ctx }),
      });
    try {
      // The Run Manifest shows browser:navigate as "Open <url>" (browser:goto):
      // a plugin must not run under that navigation grant.
      expect(isBuiltinActuatorOperation('browser', 'navigate')).toBe(true);
      expect(register('browser', 'navigate')).toThrow(
        '[OP_REGISTRY_PLUGIN_CONFIG] browser:navigate is an alias of browser:goto'
      );
      // Legacy qualified spellings fold elsewhere too.
      expect(register('mission', 'list')).toThrow(
        '[OP_REGISTRY_PLUGIN_CONFIG] mission:list is an alias of system:list_missions'
      );
      expect(register('mission', 'anything')).toThrow('is an alias of system:anything');
      expect(listPluginActuatorOperations()).toHaveLength(0);
    } finally {
      resetPluginActuatorOperationsForTests();
    }
  });

  it('resolves a registered operation with actuator provenance', () => {
    const resolved = resolveActuatorOperation('service', 'api');
    expect(resolved).toMatchObject({
      domain: 'service',
      action: 'api',
      actuatorId: 'service-actuator',
      stepType: 'apply',
      source: 'actuator-op-registry',
      manifestPath: 'libs/actuators/service-actuator/manifest.json',
    });
    expect(resolved?.modulePath).toBe('dist/libs/actuators/service-actuator/src/index.js');
  });

  it('derives the dispatch module from the manifest entrypoint', () => {
    const resolved = resolveActuatorOperation('video-composition', 'prepare_video_composition');
    expect(resolved).toMatchObject({
      actuatorId: 'video-composition-actuator',
      manifestPath: 'libs/actuators/video-composition-actuator/manifest.json',
      modulePath: 'dist/libs/actuators/video-composition-actuator/src/index.js',
    });
  });

  it('resolves governed operation budgets without importing the actuator', () => {
    expect(resolveActuatorOperationTimeout('system', 'exec')).toBe(120000);
    expect(resolveActuatorOperation('system', 'exec')).toMatchObject({ timeoutMs: 120000 });
  });

  it('rejects manifest entrypoints that could escape the actuator directory', () => {
    expect(resolveActuatorModulePath('service-actuator', 'src/index.ts')).toBe(
      'dist/libs/actuators/service-actuator/src/index.js'
    );
    expect(() => resolveActuatorModulePath('service-actuator', '../shared.js')).toThrow(
      '[OP_RESOLUTION_MANIFEST]'
    );
    expect(() => resolveActuatorModulePath('service-actuator', '/tmp/escape.js')).toThrow(
      '[OP_RESOLUTION_MANIFEST]'
    );
    expect(() => resolveActuatorModulePath('../outside', 'src/index.js')).toThrow(
      '[OP_RESOLUTION_MANIFEST]'
    );
    expect(() => resolveActuatorModulePath('nested/actuator', 'src/index.js')).toThrow(
      '[OP_RESOLUTION_MANIFEST]'
    );
    expect(() => resolveActuatorModulePath('nested\\actuator', 'src/index.js')).toThrow(
      '[OP_RESOLUTION_MANIFEST]'
    );
  });

  it('fails loudly for unknown ops instead of defaulting to apply', () => {
    expect(() => determineActuatorStepType('file', 'stta')).toThrowError(
      /\[UNKNOWN_OP\] Unknown op "stta" for domain "file"/
    );
  });

  // The secure-I/O guarded recursive scan is intentionally broader than a
  // unit-level fixture (~50s single-core locally and growing with the
  // actuator tree). Under parallel CI workers it can take several times
  // longer, so keep the guard generous enough to detect a real hang without
  // making normal CI load flaky.
  it('keeps actuator sources free of silent default ctx fallthroughs', { timeout: 360_000 }, () => {
    const actuatorRoot = pathResolver.rootResolve('libs/actuators');
    const scanTargets = [
      ...collectSourceFiles(actuatorRoot),
      pathResolver.rootResolve('scripts/run_pipeline.ts'),
    ];
    const offenders = scanTargets.filter((file) =>
      String(safeReadFile(file, { encoding: 'utf8' }) || '').match(
        /default:\s*(?:return ctx;|return currentCtx;|return;)/m
      )
    );

    expect(offenders).toEqual([]);
  });
});

describe('scenario-op-override seam (ES-02)', () => {
  const handler = async (
    _op: string,
    _params: Record<string, unknown>,
    ctx: Record<string, unknown>
  ) => ({
    handled: true,
    ctx,
  });

  it('is a no-op while unregistered: resolution is exactly the registry path', () => {
    expect(getScenarioOpOverride()).toBeUndefined();
    expect(resolveScenarioOpOverride('service', 'api')).toBeNull();
    expect(isScenarioApprovalGranted('service', 'api')).toBe(false);
    expect(resolveActuatorOperation('service', 'api')).toMatchObject({
      source: 'actuator-op-registry',
      actuatorId: 'service-actuator',
    });
    expect(() => resolveActuatorOperation('scenario-demo', 'apply_thing')).toThrow('[UNKNOWN_OP]');
  });

  it('serves fixture ops before registry lookup and restores on dispose', () => {
    const seen: string[] = [];
    const dispose = registerScenarioOpOverride({
      resolve: (request) => {
        seen.push(`${request.purpose}:${request.op}`);
        if (request.op === 'service:api' || request.op === 'scenario-demo:apply_thing') {
          return { handler };
        }
        if (request.op === 'service:blocked')
          throw new Error('[SCENARIO_UNSTUBBED_OP] service:blocked');
        return undefined;
      },
      approvalGranted: () => true,
    });
    try {
      const served = resolveActuatorOperation('service', 'api');
      expect(served).toMatchObject({
        source: 'scenario-fixture',
        actuatorId: 'scenario-fixture',
        stepType: 'apply',
      });
      expect(served?.handler).toBe(handler);
      // Unknown to the registry, still served: the override runs before step-type lookup.
      expect(resolveActuatorOperation('scenario-demo', 'apply_thing')).toMatchObject({
        source: 'scenario-fixture',
        stepType: 'apply',
      });
      expect(() => resolveActuatorOperation('service', 'blocked')).toThrow(
        '[SCENARIO_UNSTUBBED_OP]'
      );
      // undefined leaves the op on its normal path.
      expect(
        resolveActuatorOperation('video-composition', 'prepare_video_composition')
      ).toMatchObject({
        source: 'actuator-op-registry',
      });
      // Approval is granted only for fixture-served ops.
      expect(isScenarioApprovalGranted('service', 'api')).toBe(true);
      expect(isScenarioApprovalGranted('service', 'blocked')).toBe(false);
      expect(isScenarioApprovalGranted('video-composition', 'prepare_video_composition')).toBe(
        false
      );
      expect(seen).toContain('approval-probe:service:api');
      expect(() => registerScenarioOpOverride({ resolve: () => undefined })).toThrow(
        /scenario-op-override/
      );
    } finally {
      dispose();
    }
    expect(getScenarioOpOverride()).toBeUndefined();
    expect(resolveActuatorOperation('service', 'api')).toMatchObject({
      source: 'actuator-op-registry',
    });
  });
});
