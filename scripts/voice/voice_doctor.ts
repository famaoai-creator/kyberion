/**
 * Voice doctor (VOICE-02): `pnpm kyberion voice doctor [--json] [--mission <ID>]`.
 *
 * One ok|warn|fail readiness report (shared XC-02 shape) over the pieces a
 * spoken reply depends on: the managed voice runtime, a voice profile, the
 * macOS microphone grant, and mission-scoped voice consent. Consent that is
 * merely not granted yet is an operator gate (warn + resume command), never a
 * failure — see `readinessSeverityFromPreflightStatus`.
 *
 * Exit code: fail → 1, warn/ok → 0 (`readinessExitCode`).
 */
import * as path from 'node:path';
import {
  buildReadinessReport,
  readinessExitCode,
  readinessSeverityFromPreflightStatus,
  type OperatorReadinessCheck,
  type OperatorReadinessReport,
} from '@agent/core/contracts/readiness-report';
import { createStandardYargs } from '@agent/core/cli-utils';
import { checkMeetingParticipationConsent } from '@agent/core/meeting/meeting-participation-coordinator';
import { pathResolver } from '@agent/core/path-resolver';
import { hostNodePlatform, isMacOS } from '@agent/core/platform-facts';
import { safeExistsSync, safeReaddir } from '@agent/core/secure-io';
import { probeMacOSNativeAutomation } from '@agent/core/macos-native-automation';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';
import {
  runVoiceSetup,
  summarizeVoiceSetupStatus,
  voiceSetupReadiness,
  type VoiceSetupRow,
} from './voice_setup.js';

export interface VoiceDoctorDeps {
  platform?: NodeJS.Platform;
  missionId?: string;
  tenantSlug?: string;
  runtimeRows?: () => Promise<readonly Pick<VoiceSetupRow, 'toolId' | 'status' | 'detail'>[]>;
  voiceProfileCount?: () => number;
  microphone?: () => { microphone?: string; host_app?: string };
  consent?: typeof checkMeetingParticipationConsent;
}

const MICROPHONE_WARMUP_COMMAND = 'pnpm kyberion permissions warmup';

function defaultVoiceProfileCount(): number {
  const storeDir = pathResolver.shared('runtime/voice-profiles');
  if (!safeExistsSync(storeDir)) return 0;
  return safeReaddir(storeDir).filter((entry) =>
    safeExistsSync(path.join(storeDir, entry, 'metadata.json'))
  ).length;
}

async function runtimeCheck(deps: VoiceDoctorDeps): Promise<OperatorReadinessCheck> {
  let rows: readonly Pick<VoiceSetupRow, 'toolId' | 'status' | 'detail'>[];
  try {
    rows = await (deps.runtimeRows ?? (() => runVoiceSetup({ apply: false })))();
  } catch (err: unknown) {
    return {
      id: 'voice.runtime',
      severity: 'fail',
      summary: `voice runtime probe failed: ${err instanceof Error ? err.message : String(err)}`,
      next: 'pnpm kyberion voice setup',
    };
  }
  const ready = rows.filter((row) => row.status === 'ready').map((row) => row.toolId);
  const needsInstall = rows
    .filter((row) => row.status === 'needs_install')
    .map((row) => row.toolId);
  const setupStatus = summarizeVoiceSetupStatus(rows);
  // VOICE-03: severity comes from the shared setup→readiness map, not a local one.
  const severity = voiceSetupReadiness(rows).status;
  if (ready.length === 0) {
    return {
      id: 'voice.runtime',
      severity,
      summary:
        setupStatus === 'unsupported'
          ? 'no managed voice runtime is supported on this host'
          : 'no managed voice runtime is installed',
      next: 'pnpm kyberion voice setup --apply',
      evidence: { needs_install: needsInstall },
    };
  }
  if (needsInstall.length > 0) {
    return {
      id: 'voice.runtime',
      severity,
      summary: `${ready.length} voice runtime(s) ready; ${needsInstall.length} optional runtime(s) not installed`,
      next: 'pnpm kyberion voice setup --apply',
      evidence: { ready, needs_install: needsInstall },
    };
  }
  return {
    id: 'voice.runtime',
    severity,
    summary: `${ready.length} voice runtime(s) ready`,
    evidence: { ready },
  };
}

function profileCheck(deps: VoiceDoctorDeps): OperatorReadinessCheck {
  const count = (deps.voiceProfileCount ?? defaultVoiceProfileCount)();
  if (count > 0) {
    return {
      id: 'voice.profile',
      severity: 'ok',
      summary: `voice profile store contains ${count} profile(s)`,
    };
  }
  return {
    id: 'voice.profile',
    severity: 'fail',
    summary: 'voice profile store has no profiles',
    next: 'pnpm pipeline --input knowledge/product/pipeline-templates/voice-onboarding.json',
  };
}

function microphoneCheck(deps: VoiceDoctorDeps): OperatorReadinessCheck {
  const platform = deps.platform ?? hostNodePlatform();
  if (!isMacOS(platform)) {
    return {
      id: 'voice.microphone',
      severity: 'ok',
      summary: `OS microphone permission probe is not applicable on ${platform}`,
    };
  }
  let native: { microphone?: string; host_app?: string } | undefined;
  try {
    native = (deps.microphone ?? probeMacOSNativeAutomation)();
  } catch {
    native = undefined;
  }
  const host = native?.host_app ? ` for ${native.host_app}` : '';
  switch (native?.microphone) {
    case 'granted':
      return {
        id: 'voice.microphone',
        severity: 'ok',
        summary: `microphone permission granted${host}`,
      };
    case 'not_determined':
      return {
        id: 'voice.microphone',
        severity: readinessSeverityFromPreflightStatus('operator_action_required'),
        summary: `microphone permission has not been requested yet${host}`,
        next: MICROPHONE_WARMUP_COMMAND,
      };
    case 'denied':
    case 'restricted':
      return {
        id: 'voice.microphone',
        severity: readinessSeverityFromPreflightStatus('operator_action_required'),
        summary: `microphone permission is ${native?.microphone}${host}`,
        next: 'System Settings > Privacy & Security > Microphone; enable the host app, then restart it',
      };
    default:
      return {
        id: 'voice.microphone',
        severity: readinessSeverityFromPreflightStatus('warn'),
        summary: 'microphone permission state could not be probed',
        next: MICROPHONE_WARMUP_COMMAND,
      };
  }
}

function consentCheck(deps: VoiceDoctorDeps): OperatorReadinessCheck {
  const missionId = deps.missionId?.trim();
  if (!missionId) {
    return {
      id: 'voice.consent',
      severity: readinessSeverityFromPreflightStatus('warn'),
      summary: 'voice consent is per mission; no mission given, so it was not checked',
      next: 'pnpm kyberion voice doctor --mission <MISSION_ID>',
    };
  }
  const consent = (deps.consent ?? checkMeetingParticipationConsent)({
    mission_id: missionId,
    ...(deps.tenantSlug ? { tenant_slug: deps.tenantSlug } : {}),
    purpose: 'voice',
  });
  if (consent.allowed) {
    return {
      id: 'voice.consent',
      severity: 'ok',
      summary: `voice consent is granted for mission ${missionId}`,
    };
  }
  if (consent.pause) {
    return {
      id: 'voice.consent',
      severity: readinessSeverityFromPreflightStatus('operator_action_required'),
      summary: consent.reason || `voice consent is not granted for mission ${missionId}`,
      next: consent.pause.resume_command,
      evidence: { human_actuation: consent.pause },
    };
  }
  return {
    id: 'voice.consent',
    severity: readinessSeverityFromPreflightStatus('fail'),
    summary: consent.reason || `voice consent is denied for mission ${missionId}`,
    next: `pnpm meeting:consent status --mission ${missionId}`,
  };
}

export async function collectVoiceDoctorReport(
  deps: VoiceDoctorDeps = {}
): Promise<OperatorReadinessReport> {
  const checks: OperatorReadinessCheck[] = [
    await runtimeCheck(deps),
    profileCheck(deps),
    microphoneCheck(deps),
    consentCheck(deps),
  ];
  return buildReadinessReport(checks);
}

export function formatVoiceDoctorReport(report: OperatorReadinessReport): string {
  const lines = [`Voice readiness: ${report.status}`];
  for (const check of report.checks) {
    lines.push(`  [${check.severity}] ${check.id}: ${check.summary}`);
    if (check.next) lines.push(`      next: ${check.next}`);
  }
  return lines.join('\n');
}

export async function main(args: string[] = []): Promise<OperatorReadinessReport> {
  const argv = await createStandardYargs(['node', 'voice_doctor', ...args])
    .option('mission', { type: 'string', describe: 'Mission whose voice consent to check' })
    .option('tenant', { type: 'string' })
    .parseSync();
  return collectVoiceDoctorReport({
    ...(argv.mission ? { missionId: String(argv.mission) } : {}),
    ...(argv.tenant ? { tenantSlug: String(argv.tenant) } : {}),
  });
}

export const runVoiceDoctorScript = defineScript({
  name: 'voice doctor',
  flags: ['json', 'quiet'],
  run: async (context) => {
    const report = await main(context.argv);
    context.print(context.json ? report : formatVoiceDoctorReport(report));
    if (readinessExitCode(report.status) !== 0) {
      throw new ScriptExitError(1, '', true, report);
    }
    return report;
  },
});

if (
  isDirectScript(import.meta.url, 'voice_doctor.ts') ||
  isDirectScript(import.meta.url, 'voice_doctor.js')
)
  void runVoiceDoctorScript();
