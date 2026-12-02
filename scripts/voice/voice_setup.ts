#!/usr/bin/env node

import * as path from 'node:path';
import { createStandardYargs } from '@agent/core/cli-utils';
import {
  markToolRuntimeInstalled,
  probeToolRuntime,
  resolveManagedToolPythonBin,
} from '@agent/core/tool/tool-runtime-registry';
import { resolveToolRuntimeDownloadCacheDir } from '@agent/core/tool/tool-runtime-policy';
import {
  readinessSeverityFromPreflightStatus,
  type OperatorReadinessSeverity,
} from '@agent/core/contracts/readiness-report';
import { pathResolver } from '@agent/core/path-resolver';
import { safeExecResult, safeExistsSync, safeMkdir } from '@agent/core/secure-io';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { isWindows } from '@agent/core/platform';
import { redactActiveSecretsForHostLog } from '@agent/core/secret/secret-guard';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import {
  discoverLocalSttBackends,
  resetLocalSttDiscoveryCache,
} from '@agent/core/local-stt-discovery';

const VOICE_TOOL_IDS = [
  'mlx_audio',
  'mlx_whisper',
  'faster_whisper',
  'kokoro_tts',
  'pocket_tts',
  'ten_vad',
  'silero_vad',
] as const;
const MANAGED_PYTHON_VERSION =
  getRegisteredEnvText('KYBERION_MANAGED_PYTHON_VERSION')?.trim() || '3.11';

type VoiceToolId = (typeof VOICE_TOOL_IDS)[number];

export type VoiceSetupRow = {
  toolId: VoiceToolId;
  managedEnvPath: string;
  installed: boolean;
  installAction: string;
  pythonBin: string | null;
  status: 'ready' | 'needs_install' | 'unsupported';
  detail: string;
};

function resolveManagedPythonPath(managedEnvPath: string): string {
  if (isWindows()) {
    return path.join(managedEnvPath, 'Scripts', 'python.exe');
  }
  return path.join(managedEnvPath, 'bin', 'python');
}

function voiceRuntimeInstallEnv(): Record<string, string> {
  // Download caches (re-generable) live on the cache floor; the venvs they feed
  // install under the canonical runtime root via the registry.
  const cacheRoot = resolveToolRuntimeDownloadCacheDir('mlx-audio');
  const uvCache = path.join(cacheRoot, 'uv');
  const xdgCache = path.join(cacheRoot, 'xdg');
  const huggingFaceCache = path.join(cacheRoot, 'huggingface');
  for (const cachePath of [uvCache, xdgCache, huggingFaceCache]) {
    safeMkdir(cachePath, { recursive: true });
  }
  return {
    UV_CACHE_DIR: uvCache,
    PIP_CACHE_DIR: path.join(cacheRoot, 'pip'),
    XDG_CACHE_HOME: xdgCache,
    HF_HOME: huggingFaceCache,
  };
}

// Same resolver as meeting preflight and the speak CLI: the registry's
// canonical managed env (`active/shared/runtime/tool-runtimes/<dir>`).
function resolveManagedPythonBin(toolId: VoiceToolId): string | null {
  return resolveManagedToolPythonBin(toolId);
}

function isManagedPythonCurrent(pythonBin: string | null): boolean {
  if (!pythonBin) return false;
  const result = safeExecResult(
    pythonBin,
    ['-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}")'],
    { timeoutMs: 10_000, maxOutputMB: 1 }
  );
  return result.status === 0 && result.stdout.trim() === MANAGED_PYTHON_VERSION;
}

function isManagedVoiceRuntimeHealthy(toolId: VoiceToolId, pythonBin: string | null): boolean {
  if (!isManagedPythonCurrent(pythonBin)) return false;
  const imports: Record<VoiceToolId, string> = {
    mlx_audio: 'import mlx_audio',
    mlx_whisper: 'import mlx_whisper',
    faster_whisper: 'import faster_whisper',
    kokoro_tts: 'import kokoro, soundfile, unidic_lite',
    pocket_tts: 'import pocket_tts, scipy',
    ten_vad: 'import numpy, ten_vad',
    silero_vad: 'import numpy, onnxruntime',
  };
  const result = safeExecResult(pythonBin!, ['-c', imports[toolId]], {
    timeoutMs: 30_000,
    maxOutputMB: 1,
  });
  return result.status === 0;
}

function installManagedVoiceRuntime(toolId: VoiceToolId): VoiceSetupRow {
  const resolution = probeToolRuntime(toolId, 'approved_install');
  const backend = resolution.install_backend;
  const installEnv = voiceRuntimeInstallEnv();
  if (!backend) {
    return {
      toolId,
      managedEnvPath: resolution.managed_env_path,
      installed: false,
      installAction: 'manual',
      pythonBin: resolveManagedPythonBin(toolId),
      status: 'unsupported',
      detail: `No install backend registered for ${toolId}.`,
    };
  }

  if (backend.command === 'uv' && backend.args?.[0] === 'pip' && backend.args?.[1] === 'install') {
    const rootDir = pathResolver.rootDir();
    safeMkdir(resolution.managed_env_path, { recursive: true });

    const venvArgs = ['venv', '--python', MANAGED_PYTHON_VERSION];
    // An existing runtime may have been created with the old system Python.
    // Recreate only this narrow managed runtime so the TTS package can use its
    // current Qwen3-TTS implementation.
    if (safeExistsSync(resolution.managed_env_path)) venvArgs.push('--clear');
    venvArgs.push(resolution.managed_env_path);
    const venvResult = safeExecResult('uv', venvArgs, {
      cwd: rootDir,
      env: installEnv,
      timeoutMs: 120_000,
      maxOutputMB: 8,
    });
    if (venvResult.status !== 0) {
      throw new Error(
        `uv venv failed for ${toolId}: ${venvResult.stderr || venvResult.error?.message || 'unknown error'}`
      );
    }

    const pythonBin = resolveManagedPythonPath(resolution.managed_env_path);
    const installArgs = ['pip', 'install', '--python', pythonBin, ...backend.args.slice(2)];
    const installResult = safeExecResult('uv', installArgs, {
      cwd: rootDir,
      env: installEnv,
      timeoutMs: 300_000,
      maxOutputMB: 32,
    });
    if (installResult.status !== 0) {
      throw new Error(
        `uv pip install failed for ${toolId}: ${installResult.stderr || installResult.error?.message || 'unknown error'}`
      );
    }
    if (!isManagedVoiceRuntimeHealthy(toolId, pythonBin))
      throw new Error(`Post-install Python or package check failed for ${toolId}`);

    markToolRuntimeInstalled(toolId, {
      action: 'voice_setup',
      command: 'uv',
      args: installArgs,
      notes: `Managed runtime installed into ${resolution.managed_env_path}`,
    });

    return {
      toolId,
      managedEnvPath: resolution.managed_env_path,
      installed: true,
      installAction: 'applied',
      pythonBin,
      status: 'ready',
      detail: `Installed into ${resolution.managed_env_path}`,
    };
  }

  const result = safeExecResult(backend.command, backend.args || [], {
    cwd: pathResolver.rootDir(),
    timeoutMs: 300_000,
    maxOutputMB: 32,
  });
  if (result.status !== 0) {
    throw new Error(
      `${backend.command} ${backend.args?.join(' ') || ''} failed for ${toolId}: ${result.stderr || result.error?.message || 'unknown error'}`
    );
  }
  const pythonBin = resolveManagedPythonBin(toolId);
  if (!isManagedVoiceRuntimeHealthy(toolId, pythonBin))
    throw new Error(`Post-install Python or package check failed for ${toolId}`);
  markToolRuntimeInstalled(toolId, {
    action: 'voice_setup',
    command: backend.command,
    args: backend.args,
    notes: `Installed via registered backend into ${resolution.managed_env_path}`,
  });
  return {
    toolId,
    managedEnvPath: resolution.managed_env_path,
    installed: true,
    installAction: 'applied',
    pythonBin,
    status: 'ready',
    detail: `Installed via ${backend.command}`,
  };
}

function inspectVoiceRuntime(toolId: VoiceToolId): VoiceSetupRow {
  const installedResolution = probeToolRuntime(toolId, 'installed');
  const approvedResolution = probeToolRuntime(toolId, 'approved_install');
  const pythonBin = resolveManagedPythonBin(toolId);
  const supported =
    installedResolution.tool.platforms.includes('any') ||
    installedResolution.tool.platforms.includes(process.platform as any);
  if (!supported) {
    return {
      toolId,
      managedEnvPath: installedResolution.managed_env_path,
      installed: false,
      installAction: 'skip',
      pythonBin,
      status: 'unsupported',
      detail: `Unsupported on ${process.platform}`,
    };
  }
  if (pythonBin) {
    const current = isManagedVoiceRuntimeHealthy(toolId, pythonBin);
    return {
      toolId,
      managedEnvPath: installedResolution.managed_env_path,
      installed: current,
      installAction: current ? 'none' : 'pending',
      pythonBin,
      status: current ? 'ready' : 'needs_install',
      detail: current
        ? `Managed Python ${MANAGED_PYTHON_VERSION} and ${toolId} dependencies found at ${pythonBin}`
        : `Managed Python or ${toolId} dependencies require setup (found at ${pythonBin})`,
    };
  }
  return {
    toolId,
    managedEnvPath: approvedResolution.managed_env_path,
    installed: false,
    installAction: 'pending',
    pythonBin: null,
    status: 'needs_install',
    detail: approvedResolution.reason,
  };
}

function voiceSetupInstallCommand(rows: readonly VoiceSetupRow[]): string | undefined {
  const tools = rows.filter(({ status }) => status === 'needs_install').map(({ toolId }) => toolId);
  return tools.length
    ? `pnpm kyberion voice setup --apply ${tools.map((toolId) => `--tool ${toolId}`).join(' ')}`
    : undefined;
}

export function formatVoiceSetupReport(rows: VoiceSetupRow[], apply: boolean): string[] {
  const lines = ['Voice runtime setup', ''];
  for (const row of rows) {
    const icon = row.status === 'ready' ? 'OK' : row.status === 'needs_install' ? 'WARN' : 'SKIP';
    lines.push(`[${icon}] ${row.toolId}`);
    lines.push(`  managed_env: ${row.managedEnvPath}`);
    lines.push(`  detail: ${row.detail}`);
    if (row.pythonBin) {
      lines.push(`  python: ${row.pythonBin}`);
    }
  }
  lines.push('');
  const localStt = discoverLocalSttBackends();
  if (localStt.length > 0) {
    lines.push('Local STT detected');
    for (const backend of localStt) {
      lines.push(
        `  [OK] ${backend.backend} via ${backend.source}${backend.executable ? `: ${backend.executable}` : backend.python_bin ? `: ${backend.python_bin}` : ''}`
      );
    }
  } else {
    lines.push('Local STT detected: none');
  }
  lines.push('');
  const installCommand = voiceSetupInstallCommand(rows);
  if (installCommand)
    lines.push(
      `${apply ? 'Retry after reviewing the failed rows' : 'Next step'}: \`${installCommand}\``
    );
  lines.push('Verify: `pnpm pipeline voice-health-check`');
  lines.push(
    'Meeting/browser adjuncts: `pnpm env:bootstrap --manifest meeting-participation-runtime --apply`'
  );
  return lines;
}

export async function runVoiceSetup(options: {
  apply: boolean;
  toolIds?: readonly VoiceToolId[];
}): Promise<VoiceSetupRow[]> {
  const rows: VoiceSetupRow[] = [];
  for (const toolId of options.toolIds ?? VOICE_TOOL_IDS) {
    const current = inspectVoiceRuntime(toolId);
    if (options.apply && current.status === 'needs_install') {
      try {
        rows.push(installManagedVoiceRuntime(toolId));
      } catch (error) {
        rows.push({
          ...current,
          installAction: 'failed',
          detail: redactActiveSecretsForHostLog(
            error instanceof Error ? error.message : String(error),
            '[REDACTED_SECRET]'
          ).slice(0, 1500),
        });
      } finally {
        // The runtime just installed may be a local STT backend (mlx_whisper,
        // faster_whisper): drop the cached probe so this and later processes see it.
        resetLocalSttDiscoveryCache({ disk: true });
      }
    } else {
      rows.push(current);
    }
  }
  return rows;
}

export async function main(args: string[] = []): Promise<{
  rows: VoiceSetupRow[];
  apply: boolean;
  localStt: ReturnType<typeof discoverLocalSttBackends>;
}> {
  const argv = await createStandardYargs(['node', 'voice_setup', ...args])
    .option('apply', { type: 'boolean', default: false })
    .option('tool', {
      type: 'array',
      string: true,
      choices: [...VOICE_TOOL_IDS],
      describe: 'Inspect or install only the selected voice runtime (repeatable)',
    })
    .parseSync();

  const selectedTools = (argv.tool as VoiceToolId[] | undefined) ?? [...VOICE_TOOL_IDS];
  const rows = await runVoiceSetup({ apply: Boolean(argv.apply), toolIds: selectedTools });
  return { rows, apply: Boolean(argv.apply), localStt: discoverLocalSttBackends() };
}

export const runVoiceSetupScript = defineScript({
  name: 'voice setup',
  flags: ['json', 'quiet'],
  run: async (context) => {
    const { rows, apply, localStt } = await main(context.argv);
    const status = summarizeVoiceSetupStatus(rows);
    const installCommand = voiceSetupInstallCommand(rows);
    if (context.json) {
      context.print({
        status,
        readiness: voiceSetupReadiness(rows),
        apply,
        ...(installCommand ? { install_command: installCommand } : {}),
        verify_command: 'pnpm pipeline voice-health-check',
        rows,
        local_stt: localStt,
      });
    } else {
      context.print(formatVoiceSetupReport(rows, apply).join('\n'));
    }
    if (apply && rows.some((row) => row.status === 'needs_install')) {
      throw new ScriptExitError(1, 'voice runtime setup is incomplete');
    }
    return rows;
  },
});

/**
 * VOICE-03: voice-setup statuses on the shared readiness scale. A runtime that
 * is not installed yet is an operator gate (warn), and one this host cannot use
 * is not applicable (ok) — neither is a failure of the surface by itself.
 */
const VOICE_SETUP_PREFLIGHT_STATUS: Record<VoiceSetupRow['status'], string> = {
  ready: 'ok',
  needs_install: 'operator_action_required',
  unsupported: 'ok',
};

export function voiceSetupRowSeverity(status: VoiceSetupRow['status']): OperatorReadinessSeverity {
  return readinessSeverityFromPreflightStatus(VOICE_SETUP_PREFLIGHT_STATUS[status]);
}

/** Overall setup verdict: no ready runtime is `fail` (matches voice doctor); otherwise the worst row. */
export function voiceSetupReadiness(rows: readonly Pick<VoiceSetupRow, 'toolId' | 'status'>[]): {
  status: OperatorReadinessSeverity;
  rows: Array<{ toolId: string; severity: OperatorReadinessSeverity }>;
} {
  const perRow = rows.map(({ toolId, status }) => ({
    toolId,
    severity: voiceSetupRowSeverity(status),
  }));
  const status: OperatorReadinessSeverity = !rows.some((row) => row.status === 'ready')
    ? 'fail'
    : perRow.some((row) => row.severity === 'warn')
      ? 'warn'
      : 'ok';
  return { status, rows: perRow };
}

export function summarizeVoiceSetupStatus(rows: readonly Pick<VoiceSetupRow, 'status'>[]) {
  if (rows.some((row) => row.status === 'needs_install')) return 'needs_install';
  return rows.some((row) => row.status === 'ready') ? 'ready' : 'unsupported';
}

if (
  isDirectScript(import.meta.url, 'voice_setup.ts') ||
  isDirectScript(import.meta.url, 'voice_setup.js')
)
  void runVoiceSetupScript();
