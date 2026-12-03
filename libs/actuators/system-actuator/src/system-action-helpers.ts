import { assertSafeRepositoryPath, safeExistsSync, safeLstat } from '@agent/core/secure-io';
import { parsePersistedPipelineStrategy, readJson } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { platformFacts } from '@agent/core/platform-facts';
import { ensureDefaultOpPreflight } from '@agent/core/pipeline/op-preflight-defaults';
import { runOpPreflight } from '@agent/core/pipeline/op-preflight';
import { createApprovalRequest, loadApprovalRequest } from '@agent/core/governance';
import {
  approvalMatchesBinding,
  desktopApprovalBinding,
  desktopCharterAdmission,
} from './system-desktop-approval.js';
import {
  approvalUsabilityRefusal,
  type ApprovalRequestRecord,
} from '@agent/core/governance/approval-store';
import {
  activateApplication,
  detectFocusedInput,
  getFrontmostApplicationName,
  getActiveChromeTab,
  listKnownAppCapabilities,
  listTerminalTargets,
  listChromeTabs,
  activateChromeTabByTitle,
  activateChromeTabByUrl,
  closeChromeTabByTitle,
  closeChromeTabByUrl,
  emptyFinderTrash,
  revealFinderPath,
  openFinderPath,
  keystrokeText,
  pasteText,
} from '@agent/core/virtual/os-automation';
import { fillFocusedInputFromSealedHandle } from './desktop-sealed-fill.js';
import { emitComputerSurfacePatch } from '@agent/core/virtual/computer-surface';
import { systemFocusHelpers } from './system-focus-helpers.js';
import { executePipeline } from './system-pipeline-helpers.js';
import { resolveSystemClickCoordinate } from './system-mark-target.js';
import { executeComputerAssist } from './computer-assist.js';
import {
  applyInteractionOutcome,
  stampInteractionError,
  tccPauseFromError,
} from './system-computer-outcome.js';
import { handleAxInteraction, isAxInteraction } from './system-desktop-ax.js';

/** Separation of duties: an unusable approval is treated as missing (refusal audited). */
const isUsableComputerApproval = (request: ApprovalRequestRecord): boolean =>
  !approvalUsabilityRefusal(request, 'system_actuator_computer');

/**
 * Postcondition evidence attached to a mutating result. `matched === true`
 * promotes the outcome to `delivered_verified`, `false` demotes it to
 * `delivery_uncertain`; an unavailable read attaches nothing.
 */
interface InteractionVerification {
  kind: 'frontmost_application' | 'active_tab' | 'tab_absence';
  expected: string;
  observed: string;
  matched: boolean;
}

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function verifyFrontmostApplication(
  expected: string
): Promise<InteractionVerification | null> {
  const target = expected.trim();
  if (!target) return null;
  // `activate` is asynchronous: poll briefly for the frontmost flip.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const observed = getFrontmostApplicationName();
    if (!observed) return null;
    if (observed.trim().toLowerCase() === target.toLowerCase()) {
      return { kind: 'frontmost_application', expected: target, observed, matched: true };
    }
    if (attempt < 2) await sleepMs(200);
  }
  const observed = getFrontmostApplicationName();
  if (!observed) return null;
  return { kind: 'frontmost_application', expected: target, observed, matched: false };
}

function verifyActiveTab(expected: {
  title?: string;
  url?: string;
  application: string;
}): InteractionVerification | null {
  const active = getActiveChromeTab(expected.application);
  if (!active) return null;
  const needle = (expected.title || expected.url || '').trim().toLowerCase();
  if (!needle) return null;
  const haystack = (expected.title ? active.title : active.url).toLowerCase();
  return {
    kind: 'active_tab',
    expected: expected.title || expected.url || '',
    observed: expected.title ? active.title : active.url,
    matched: haystack.includes(needle),
  };
}

function verifyTabAbsence(expected: {
  title?: string;
  url?: string;
  application: string;
}): InteractionVerification | null {
  const needle = (expected.title || expected.url || '').trim().toLowerCase();
  if (!needle) return null;
  const tabs = listChromeTabs(expected.application);
  const remaining = tabs.find((tab) =>
    (expected.title ? tab.title : tab.url).toLowerCase().includes(needle)
  );
  return {
    kind: 'tab_absence',
    expected: expected.title || expected.url || '',
    observed: remaining ? (expected.title ? remaining.title : remaining.url) : '',
    matched: !remaining,
  };
}

export interface SystemPipelineStep {
  type: 'capture' | 'transform' | 'apply' | 'control';
  op: string;
  params: any;
}

export interface SystemAction {
  action: 'pipeline' | 'reconcile';
  steps?: SystemPipelineStep[];
  strategy_path?: string;
  context?: Record<string, any>;
  options?: {
    max_steps?: number;
    timeout_ms?: number;
  };
}

export interface ComputerInteractionAction {
  version: '0.1';
  kind: 'computer_interaction';
  session_id?: string;
  target?: {
    executor?: 'browser' | 'terminal' | 'system';
    display_id?: string;
    application?: string;
    focus_target_id?: string;
    focus_target_match_policy?: 'strict' | 'prefix' | 'contains';
  };
  action: {
    type:
      | 'left_click'
      | 'double_click'
      | 'right_click'
      | 'mouse_move'
      | 'activate_application'
      | 'detect_focused_input'
      | 'remember_focused_target'
      | 'type_into_focused_input'
      | 'submit_focused_input'
      | 'list_known_app_capabilities'
      | 'list_terminal_targets'
      | 'list_tabs'
      | 'activate_tab_by_title'
      | 'activate_tab_by_url'
      | 'close_tab_by_title'
      | 'close_tab_by_url'
      | 'reveal_path'
      | 'open_path'
      | 'empty_trash'
      | 'type'
      | 'key'
      | 'voice_input_toggle'
      | 'wait'
      | 'llm_assist'
      | 'ax_runtime_status'
      | 'ax_snapshot'
      | 'ax_find'
      | 'ax_list_windows'
      | 'ax_list_apps'
      | 'ax_list_displays'
      | 'ax_list_surfaces'
      | 'ax_list_notifications'
      | 'ax_click'
      | 'ax_type'
      | 'ax_press'
      | 'ax_scroll'
      | 'ax_scroll_to'
      | 'ax_set_value'
      | 'ax_select'
      | 'ax_clear'
      | 'ax_focus'
      | 'ax_toggle'
      | 'ax_check'
      | 'ax_uncheck'
      | 'ax_expand'
      | 'ax_collapse'
      | 'ax_right_click'
      | 'ax_get'
      | 'ax_is'
      | 'ax_session_end'
      | 'ax_session_gc'
      | 'ax_wait'
      | 'ax_permissions'
      | 'ax_focus_window'
      | 'ax_move_window'
      | 'ax_resize_window'
      | 'ax_minimize_window'
      | 'ax_maximize_window'
      | 'ax_restore_window'
      | 'ax_open_system_surface'
      | 'ax_launch'
      | 'ax_close_app'
      | 'ax_dismiss_notification'
      | 'ax_dismiss_all_notifications'
      | 'ax_notification_action'
      | 'ax_clipboard_get'
      | 'ax_clipboard_set'
      | 'ax_clipboard_clear';
    goal?: string;
    observation?: string;
    coordinate?: { x: number; y: number };
    /** `mark:<n>` from vision mark_elements; used only when coordinate is absent. */
    target_mark?: string;
    mark_session_id?: string;
    marks_id?: string;
    text?: string;
    key?: string;
    modifiers?: string[];
    dictation_keycode?: number;
    path?: string;
    url?: string;
    application?: string;
    title?: string;
    approval_request_id?: string;
    focus_target_id?: string;
    input_strategy?: 'keystroke' | 'paste';
    /** DESK-03: sealed-material handle typed into the focused input (exclusive with `text`). */
    sealed_handle?: string;
    /** DESK-04: live desktop login role lease (`DLL-…`); required for handles sealed with role `login`. */
    login_lease_id?: string;
    timeout_ms?: number;
    qualified_ref?: string;
    native_id?: string;
    window_id?: string;
    role?: string;
    name?: string;
    value?: string;
    direction?: string;
    task_session_id?: string;
    property?: string;
    limit?: number;
    surface?: string;
    wait_for?: string;
    wait_for_gone?: string;
    agent_id?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    ms?: number;
    event?: string;
    predicate?: string;
    action?: string;
    count?: number;
    menu?: boolean;
    menu_closed?: boolean;
    notification?: boolean;
    index?: number;
    expected_app?: string;
    expected_title?: string;
    format?: string;
    image?: string;
    file_urls?: string[];
    force?: boolean;
    activate?: boolean;
    cdp?: boolean | number;
    no_attach?: boolean;
    app_args?: string[];
    app_env?: Record<string, string>;
    cwd?: string;
  };
}

function loadRememberedFocusTarget(targetId?: string) {
  return systemFocusHelpers.loadRememberedFocusTarget(targetId);
}

function rememberFocusedTarget(explicitId: string | undefined, focusedInput: any) {
  return systemFocusHelpers.rememberFocusedTarget(explicitId, focusedInput);
}

function detectFocusedInputWithGuard(
  rememberedTarget: {
    application?: string;
    windowTitle?: string;
    role?: string;
  } | null,
  targetId?: string,
  matchPolicy: 'strict' | 'prefix' | 'contains' = 'strict'
) {
  return systemFocusHelpers.detectFocusedInputWithGuard(rememberedTarget, targetId, matchPolicy);
}

async function handleComputerInteraction(input: ComputerInteractionAction) {
  const interaction = input.action;
  const focusTargetId = interaction.focus_target_id || input.target?.focus_target_id;
  const focusTargetMatchPolicy = input.target?.focus_target_match_policy || 'strict';
  const rememberedTarget = loadRememberedFocusTarget(focusTargetId);
  const application =
    interaction.application || input.target?.application || rememberedTarget?.application;
  const sessionId = input.session_id || 'computer-system';

  const emitPatch = (
    status: string,
    latestAction: string,
    detail?: string,
    target?: string,
    metadata?: Record<string, unknown>
  ) => {
    emitComputerSurfacePatch({
      sessionId,
      executor: 'system',
      status,
      latestAction,
      target,
      detail,
      metadata,
    });
  };

  if (isAxInteraction(interaction.type)) {
    return handleAxInteraction(interaction, {
      sessionId,
      application,
      emitPatch,
    });
  }

  if (interaction.type === 'detect_focused_input') {
    if (application) {
      activateApplication(application);
    }
    const focusedInput = detectFocusedInput();
    return {
      status: 'succeeded',
      results: [{ op: 'detect_focused_input', status: 'success' }],
      context: { focused_input: focusedInput },
      total_steps: 1,
    };
  }

  if (interaction.type === 'remember_focused_target') {
    if (application) {
      activateApplication(application);
    }
    const focusedInput = detectFocusedInput();
    const targetId = rememberFocusedTarget(
      interaction.focus_target_id || input.target?.focus_target_id,
      focusedInput
    );
    return {
      status: 'succeeded',
      results: [{ op: 'remember_focused_target', status: 'success' }],
      context: {
        focus_target_id: targetId,
        focused_input: focusedInput,
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'type_into_focused_input') {
    if (interaction.sealed_handle && interaction.text) {
      throw new Error('invalid_sealed_fill_text_and_handle');
    }
    if (application) {
      activateApplication(application);
    }
    const focusedInput = detectFocusedInputWithGuard(
      rememberedTarget,
      focusTargetId,
      focusTargetMatchPolicy
    );
    if (!focusedInput.editable) {
      throw new Error(`Focused element is not editable (${focusedInput.role || 'unknown'})`);
    }
    if (interaction.sealed_handle) {
      return fillFocusedInputFromSealedHandle(interaction, focusedInput, {
        keystroke: keystrokeText,
        paste: pasteText,
      });
    }
    return executePipeline(
      [
        {
          type: 'apply',
          op: interaction.input_strategy === 'keystroke' ? 'keyboard' : 'paste_text',
          params: { text: interaction.text || '' },
        },
      ],
      { focused_input: focusedInput },
      { timeout_ms: interaction.timeout_ms || 60000 }
    );
  }

  if (interaction.type === 'submit_focused_input') {
    if (application) {
      activateApplication(application);
    }
    const focusedInput = detectFocusedInputWithGuard(
      rememberedTarget,
      focusTargetId,
      focusTargetMatchPolicy
    );
    if (!focusedInput.editable) {
      throw new Error(`Focused element is not editable (${focusedInput.role || 'unknown'})`);
    }
    return executePipeline(
      [{ type: 'apply', op: 'press_key', params: { key: 'enter' } }],
      { focused_input: focusedInput },
      { timeout_ms: interaction.timeout_ms || 60000 }
    );
  }

  if (interaction.type === 'list_known_app_capabilities') {
    const capabilities = listKnownAppCapabilities();
    emitPatch('succeeded', interaction.type, 'known app capability listing', undefined, {
      capabilityCount: capabilities.length,
    });
    return {
      status: 'succeeded',
      results: [{ op: 'list_known_app_capabilities', status: 'success' }],
      context: {
        known_app_capabilities: capabilities,
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'list_terminal_targets') {
    const terminalTargets = listTerminalTargets();
    emitPatch('succeeded', interaction.type, 'terminal target listing', undefined, {
      targetCount: terminalTargets.length,
      targets: terminalTargets.map((target) => ({
        application: target.application,
        preferred: target.preferred,
        sessionCount: target.sessionCount,
        canInject: target.canInject,
      })),
    });
    return {
      status: 'succeeded',
      results: [{ op: 'list_terminal_targets', status: 'success' }],
      context: {
        terminal_targets: terminalTargets,
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'list_tabs') {
    const tabs = listChromeTabs(application || 'Google Chrome');
    emitPatch(
      'succeeded',
      interaction.type,
      `${tabs.length} tabs`,
      application || 'Google Chrome',
      {
        tabCount: tabs.length,
      }
    );
    return {
      status: 'succeeded',
      results: [{ op: 'list_tabs', status: 'success' }],
      context: {
        browser_tabs: tabs,
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'activate_tab_by_title') {
    const result = activateChromeTabByTitle(
      interaction.title || '',
      application || 'Google Chrome'
    );
    emitPatch(
      result.matched ? 'succeeded' : 'failed',
      interaction.type,
      interaction.title || '',
      application || 'Google Chrome',
      {
        title: interaction.title || '',
        matched: result.matched,
      }
    );
    return {
      status: result.matched ? 'succeeded' : 'failed',
      results: [{ op: 'activate_tab_by_title', status: result.matched ? 'success' : 'failed' }],
      context: {
        tab_activation: {
          application: application || 'Google Chrome',
          title: interaction.title || '',
          matched: result.matched,
        },
        ...(result.matched
          ? {
              verification:
                verifyActiveTab({
                  title: interaction.title || '',
                  application: application || 'Google Chrome',
                }) ?? undefined,
            }
          : {}),
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'activate_tab_by_url') {
    const result = activateChromeTabByUrl(
      interaction.url || interaction.title || '',
      application || 'Google Chrome'
    );
    emitPatch(
      result.matched ? 'succeeded' : 'failed',
      interaction.type,
      interaction.url || interaction.title || '',
      application || 'Google Chrome',
      {
        url: interaction.url || interaction.title || '',
        matched: result.matched,
      }
    );
    return {
      status: result.matched ? 'succeeded' : 'failed',
      results: [{ op: 'activate_tab_by_url', status: result.matched ? 'success' : 'failed' }],
      context: {
        tab_activation: {
          application: application || 'Google Chrome',
          url: interaction.url || interaction.title || '',
          matched: result.matched,
        },
        ...(result.matched
          ? {
              verification:
                verifyActiveTab({
                  url: interaction.url || interaction.title || '',
                  application: application || 'Google Chrome',
                }) ?? undefined,
            }
          : {}),
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'close_tab_by_title') {
    const approvalBinding = desktopApprovalBinding(interaction, input.session_id);
    const charterAdmission = desktopCharterAdmission(approvalBinding);
    const approvalRequestId = interaction.approval_request_id;
    if (!charterAdmission && !approvalRequestId) {
      const request = createApprovalRequest('sovereign_concierge', {
        channel: 'computer',
        storageChannel: 'computer',
        threadTs: input.session_id || 'computer',
        correlationId: approvalBinding.correlationId,
        requestedBy: 'system-actuator',
        kind: 'channel-approval',
        draft: {
          title: 'Approval required: close Chrome tab',
          summary: 'A computer interaction requested a destructive browser tab close operation.',
          details: 'Approve this request before running close_tab_by_title.',
          severity: 'medium',
        },
        requestedByContext: {
          surface: 'system',
          actorId: 'system-actuator',
          actorRole: 'sovereign_concierge',
          runtimeId: input.session_id,
        },
        justification: {
          reason:
            'Potentially destructive desktop operation requested through computer_interaction.',
          impactSummary: 'The first matching Chrome tab will be closed.',
          requestedEffects: ['close_chrome_tab'],
        },
        risk: {
          level: 'medium',
          restartScope: 'none',
          requiresStrongAuth: false,
          policyId: 'wf_computer_destructive_v1',
        },
        workflow: {
          workflowId: 'wf_computer_destructive_v1',
          mode: 'all_required',
          requiredRoles: ['sovereign'],
          currentStage: 'review',
          stages: [
            {
              stageId: 'review',
              requiredRoles: ['sovereign'],
              description: 'Approve destructive computer action',
            },
          ],
          approvals: [
            {
              role: 'sovereign',
              status: 'pending',
            },
          ],
        },
      });
      emitPatch('blocked', interaction.type, 'approval required', application || 'Google Chrome', {
        title: interaction.title || '',
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'close_tab_by_title', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: request.id,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    const request =
      charterAdmission || !approvalRequestId
        ? null
        : loadApprovalRequest('computer', approvalRequestId);
    if (
      !charterAdmission &&
      (!request ||
        (request.status !== 'approved' && request.status !== 'applied') ||
        !isUsableComputerApproval(request) ||
        !approvalMatchesBinding(request, approvalBinding))
    ) {
      emitPatch('blocked', interaction.type, 'approval required', application || 'Google Chrome', {
        title: interaction.title || '',
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'close_tab_by_title', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: approvalRequestId,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    const result = closeChromeTabByTitle(interaction.title || '', application || 'Google Chrome');
    emitPatch(
      result.matched ? 'succeeded' : 'failed',
      interaction.type,
      interaction.title || '',
      application || 'Google Chrome',
      {
        title: interaction.title || '',
        matched: result.matched,
      }
    );
    return {
      status: result.matched ? 'succeeded' : 'failed',
      results: [{ op: 'close_tab_by_title', status: result.matched ? 'success' : 'failed' }],
      context: {
        tab_close: {
          application: application || 'Google Chrome',
          title: interaction.title || '',
          matched: result.matched,
        },
        ...(result.matched
          ? {
              verification:
                verifyTabAbsence({
                  title: interaction.title || '',
                  application: application || 'Google Chrome',
                }) ?? undefined,
            }
          : {}),
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'close_tab_by_url') {
    const approvalBinding = desktopApprovalBinding(interaction, sessionId);
    const charterAdmission = desktopCharterAdmission(approvalBinding);
    const approvalRequestId = interaction.approval_request_id;
    if (!charterAdmission && !approvalRequestId) {
      const request = createApprovalRequest('sovereign_concierge', {
        channel: 'computer',
        storageChannel: 'computer',
        threadTs: sessionId,
        correlationId: approvalBinding.correlationId,
        requestedBy: 'system-actuator',
        kind: 'channel-approval',
        draft: {
          title: 'Approval required: close Chrome tab by URL',
          summary: 'A computer interaction requested a destructive browser tab close operation.',
          details: 'Approve this request before running close_tab_by_url.',
          severity: 'medium',
        },
        requestedByContext: {
          surface: 'system',
          actorId: 'system-actuator',
          actorRole: 'sovereign_concierge',
          runtimeId: sessionId,
        },
        justification: {
          reason:
            'Potentially destructive desktop operation requested through computer_interaction.',
          impactSummary: 'The first matching Chrome tab URL will be closed.',
          requestedEffects: ['close_chrome_tab'],
        },
        risk: {
          level: 'medium',
          restartScope: 'none',
          requiresStrongAuth: false,
          policyId: 'wf_computer_destructive_v1',
        },
        workflow: {
          workflowId: 'wf_computer_destructive_v1',
          mode: 'all_required',
          requiredRoles: ['sovereign'],
          currentStage: 'review',
          stages: [
            {
              stageId: 'review',
              requiredRoles: ['sovereign'],
              description: 'Approve destructive computer action',
            },
          ],
          approvals: [
            {
              role: 'sovereign',
              status: 'pending',
            },
          ],
        },
      });
      emitPatch('blocked', interaction.type, 'approval required', application || 'Google Chrome', {
        url: interaction.url || interaction.title || '',
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'close_tab_by_url', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: request.id,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    const request =
      charterAdmission || !approvalRequestId
        ? null
        : loadApprovalRequest('computer', approvalRequestId);
    if (
      !charterAdmission &&
      (!request ||
        (request.status !== 'approved' && request.status !== 'applied') ||
        !isUsableComputerApproval(request) ||
        !approvalMatchesBinding(request, approvalBinding))
    ) {
      emitPatch('blocked', interaction.type, 'approval required', application || 'Google Chrome', {
        url: interaction.url || interaction.title || '',
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'close_tab_by_url', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: approvalRequestId,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    const result = closeChromeTabByUrl(
      interaction.url || interaction.title || '',
      application || 'Google Chrome'
    );
    emitPatch(
      result.matched ? 'succeeded' : 'failed',
      interaction.type,
      interaction.url || interaction.title || '',
      application || 'Google Chrome',
      {
        url: interaction.url || interaction.title || '',
        matched: result.matched,
      }
    );
    return {
      status: result.matched ? 'succeeded' : 'failed',
      results: [{ op: 'close_tab_by_url', status: result.matched ? 'success' : 'failed' }],
      context: {
        tab_close: {
          application: application || 'Google Chrome',
          url: interaction.url || interaction.title || '',
          matched: result.matched,
        },
        ...(result.matched
          ? {
              verification:
                verifyTabAbsence({
                  url: interaction.url || interaction.title || '',
                  application: application || 'Google Chrome',
                }) ?? undefined,
            }
          : {}),
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'reveal_path') {
    const targetPath = interaction.path || interaction.text || '';
    if (!targetPath) {
      throw new Error('Path is required for reveal_path');
    }
    revealFinderPath(targetPath);
    const fileManager = platformFacts.commands.fileManagerApp;
    emitPatch('succeeded', interaction.type, targetPath, fileManager, { path: targetPath });
    return {
      status: 'succeeded',
      results: [{ op: 'reveal_path', status: 'success' }],
      context: {
        file_manager_action: {
          application: fileManager,
          action: 'reveal_path',
          path: targetPath,
        },
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'open_path') {
    const targetPath = interaction.path || interaction.text || '';
    if (!targetPath) {
      throw new Error('Path is required for open_path');
    }
    openFinderPath(targetPath);
    const fileManager = platformFacts.commands.fileManagerApp;
    emitPatch('succeeded', interaction.type, targetPath, fileManager, { path: targetPath });
    return {
      status: 'succeeded',
      results: [{ op: 'open_path', status: 'success' }],
      context: {
        file_manager_action: {
          application: fileManager,
          action: 'open_path',
          path: targetPath,
        },
      },
      total_steps: 1,
    };
  }

  if (interaction.type === 'empty_trash') {
    const approvalBinding = desktopApprovalBinding(interaction, input.session_id);
    const charterAdmission = desktopCharterAdmission(approvalBinding);
    const approvalRequestId = interaction.approval_request_id;
    if (!charterAdmission && !approvalRequestId) {
      const request = createApprovalRequest('sovereign_concierge', {
        channel: 'computer',
        storageChannel: 'computer',
        threadTs: input.session_id || 'computer',
        correlationId: approvalBinding.correlationId,
        requestedBy: 'system-actuator',
        kind: 'channel-approval',
        draft: {
          title: 'Approval required: empty recycle bin',
          summary: 'A computer interaction requested a destructive file manager operation.',
          details: 'Approve this request before running empty_trash.',
          severity: 'high',
        },
        requestedByContext: {
          surface: 'system',
          actorId: 'system-actuator',
          actorRole: 'sovereign_concierge',
          runtimeId: input.session_id,
        },
        justification: {
          reason: 'Destructive desktop operation requested through computer_interaction.',
          impactSummary:
            'All items currently in the recycle bin or trash will be permanently removed.',
          requestedEffects: ['empty_file_manager_trash'],
        },
        risk: {
          level: 'high',
          restartScope: 'none',
          requiresStrongAuth: false,
          policyId: 'wf_computer_destructive_v1',
        },
        workflow: {
          workflowId: 'wf_computer_destructive_v1',
          mode: 'all_required',
          requiredRoles: ['sovereign'],
          currentStage: 'review',
          stages: [
            {
              stageId: 'review',
              requiredRoles: ['sovereign'],
              description: 'Approve destructive computer action',
            },
          ],
          approvals: [
            {
              role: 'sovereign',
              status: 'pending',
            },
          ],
        },
      });
      emitPatch('blocked', interaction.type, 'approval required', 'Finder', {
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'empty_trash', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: request.id,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    const request =
      charterAdmission || !approvalRequestId
        ? null
        : loadApprovalRequest('computer', approvalRequestId);
    if (
      !charterAdmission &&
      (!request ||
        (request.status !== 'approved' && request.status !== 'applied') ||
        !isUsableComputerApproval(request) ||
        !approvalMatchesBinding(request, approvalBinding))
    ) {
      emitPatch('blocked', interaction.type, 'approval required', 'Finder', {
        approvalRequired: true,
      });
      return {
        status: 'blocked',
        results: [{ op: 'empty_trash', status: 'blocked' }],
        context: {
          approval_required: true,
          approval_request_id: approvalRequestId,
          approval_channel: 'computer',
        },
        total_steps: 1,
      };
    }

    emptyFinderTrash();
    emitPatch('succeeded', interaction.type, 'trash emptied', 'Finder', {
      destructive: true,
    });
    return {
      status: 'succeeded',
      results: [{ op: 'empty_trash', status: 'success' }],
      context: {
        file_manager_action: {
          application: 'Finder',
          action: 'empty_trash',
        },
      },
      total_steps: 1,
    };
  }

  const pointerTypes = ['left_click', 'double_click', 'right_click', 'mouse_move'];
  const coordinate = pointerTypes.includes(interaction.type)
    ? await resolveSystemClickCoordinate(interaction, input.session_id)
    : interaction.coordinate;

  const steps: SystemPipelineStep[] = [];
  if (application && interaction.type !== 'wait' && interaction.type !== 'activate_application') {
    steps.push({
      type: 'apply',
      op: 'activate_application',
      params: { application },
    });
  }

  switch (interaction.type) {
    case 'activate_application':
      steps.push({
        type: 'apply',
        op: 'activate_application',
        params: { application: application || '' },
      });
      break;
    case 'type':
      steps.push({ type: 'apply', op: 'keyboard', params: { text: interaction.text || '' } });
      break;
    case 'key': {
      const modifiers = (interaction.modifiers || []).map(String);
      steps.push(
        modifiers.length
          ? {
              type: 'apply',
              op: 'press_key',
              params: { key: interaction.key || '', modifiers },
            }
          : { type: 'apply', op: 'keyboard', params: { text: interaction.key || '' } }
      );
      break;
    }
    case 'voice_input_toggle':
      steps.push({
        type: 'apply',
        op: 'voice_input_toggle',
        params: { dictation_keycode: interaction.dictation_keycode ?? 176 },
      });
      break;
    case 'left_click':
      steps.push({
        type: 'apply',
        op: 'mouse_click',
        params: {
          x: coordinate?.x || 0,
          y: coordinate?.y || 0,
          button: 'left',
        },
      });
      break;
    case 'double_click':
      steps.push({
        type: 'apply',
        op: 'mouse_click',
        params: {
          x: coordinate?.x || 0,
          y: coordinate?.y || 0,
          button: 'left',
          click_count: 2,
        },
      });
      break;
    case 'right_click':
      steps.push({
        type: 'apply',
        op: 'mouse_click',
        params: {
          x: coordinate?.x || 0,
          y: coordinate?.y || 0,
          button: 'right',
        },
      });
      break;
    case 'mouse_move':
      steps.push({
        type: 'apply',
        op: 'mouse_move',
        params: {
          x: coordinate?.x || 0,
          y: coordinate?.y || 0,
        },
      });
      break;
    case 'wait':
      steps.push({
        type: 'apply',
        op: 'wait',
        params: {
          duration_ms: interaction.timeout_ms || 1000,
        },
      });
      break;
    default:
      throw new Error(
        `Unsupported computer interaction action for system-actuator: ${interaction.type}`
      );
  }

  const pipelineResult = await executePipeline(
    steps,
    {},
    {
      timeout_ms: interaction.timeout_ms || 60000,
    }
  );
  if (
    interaction.type === 'activate_application' &&
    (pipelineResult as Record<string, any>)?.status === 'succeeded'
  ) {
    const verification = await verifyFrontmostApplication(application || '');
    if (verification) {
      (pipelineResult as Record<string, any>).context = {
        ...(pipelineResult as Record<string, any>).context,
        verification,
      };
    }
  }
  return pipelineResult;
}

async function performReconcile(input: SystemAction) {
  const strategyPath = assertSafeRepositoryPath(
    pathResolver.rootResolve(
      input.strategy_path || 'knowledge/product/governance/system-strategy.json'
    ),
    { allowMissingLeaf: true }
  );
  if (!safeExistsSync(strategyPath) || !safeLstat(strategyPath).isFile()) {
    throw new Error(`Strategy not found: ${strategyPath}`);
  }
  const config = parsePersistedPipelineStrategy(readJson(strategyPath), 'system strategy');
  for (const strategy of config.strategies) {
    await executePipeline(strategy.pipeline, strategy.params || {}, input.options);
  }
  return { status: 'reconciled' };
}

export async function handleSystemAction(
  input: SystemAction | ComputerInteractionAction
): Promise<any> {
  if (
    (input as ComputerInteractionAction).kind === 'computer_interaction' &&
    (input as ComputerInteractionAction).action.type === 'llm_assist'
  ) {
    const assist = input as ComputerInteractionAction;
    return executeComputerAssist(
      {
        version: '0.1',
        kind: 'computer_assist',
        session_id: assist.session_id,
        target: assist.target,
        goal: assist.action.goal || '',
        observation: assist.action.observation || '',
      },
      (action) => handleSystemAction(action)
    );
  }
  if ((input as any).kind === 'computer_interaction') {
    const interaction = input as ComputerInteractionAction;
    try {
      ensureDefaultOpPreflight();
      const preflight = await runOpPreflight({
        op: `system:computer_interaction:${interaction.action.type}`,
        params: interaction.action as unknown as Record<string, unknown>,
        context: {
          ...(interaction.session_id ? { session_id: interaction.session_id } : {}),
          ...(interaction.target ? { target: interaction.target } : {}),
        },
        source: 'actuator',
      });
      if (preflight.decision !== 'allow') {
        throw new Error(
          `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || `Operation system:computer_interaction:${interaction.action.type} was not admitted.`}`
        );
      }
      const result = await handleComputerInteraction({
        ...interaction,
        action: { ...interaction.action, ...preflight.input },
      });
      return applyInteractionOutcome(result, interaction.action.type);
    } catch (error) {
      // DESK-01: a TCC denial is a human gate — return the pause, don't throw.
      const paused = tccPauseFromError(error, interaction.action.type);
      if (paused) return paused;
      throw stampInteractionError(error, interaction.action.type);
    }
  }
  if ((input as SystemAction).action === 'reconcile') {
    const systemInput = input as SystemAction;
    ensureDefaultOpPreflight();
    const preflight = await runOpPreflight({
      op: 'system:reconcile',
      params: {
        ...(systemInput.strategy_path ? { strategy_path: systemInput.strategy_path } : {}),
        ...(systemInput.options ? { options: systemInput.options } : {}),
      },
      context: systemInput.context,
      source: 'actuator',
    });
    if (preflight.decision !== 'allow') {
      throw new Error(
        `[OP_PREFLIGHT_${preflight.decision.toUpperCase()}] ${preflight.reason || 'Operation system:reconcile was not admitted.'}`
      );
    }
    const strategyPath =
      typeof preflight.input.strategy_path === 'string'
        ? preflight.input.strategy_path
        : systemInput.strategy_path;
    const options =
      preflight.input.options && typeof preflight.input.options === 'object'
        ? (preflight.input.options as SystemAction['options'])
        : systemInput.options;
    return await performReconcile({ ...systemInput, strategy_path: strategyPath, options });
  }
  return await executePipeline(
    (input as SystemAction).steps || [],
    (input as SystemAction).context || {},
    (input as SystemAction).options
  );
}
