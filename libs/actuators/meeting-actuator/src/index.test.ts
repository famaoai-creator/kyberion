import path from 'node:path';
import AjvModule from 'ajv';
import * as addFormatsModule from 'ajv-formats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileSchemaFromPath } from '@agent/core/schema-loader';
import { pathResolver } from '@agent/core/path-resolver';
import { auditChain } from '@agent/core/governance/audit-chain';
import {
  safeMkdir,
  safeReadFile,
  safeReaddir,
  safeRmSync,
  safeExistsSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import { handleAction } from './index.js';
import {
  overrideOperatorGateRootForTests,
  resetOperatorGateStoreForTests,
} from '@agent/core/surface/operator-gate-store';
import {
  overrideMeetingSpeakLeaseRootForTests,
  releaseMeetingSpeakLease,
  spawnMeetingSpeakLease,
} from './meeting-speak-lease.js';
import { parseMeetingActionInput, parseMeetingActionResult } from './meeting-actuator-helpers.js';

// These transport/consent fixtures exercise the real execution and trace path.
// Admission is covered independently in meeting-external-governance.test.ts.
vi.mock('@agent/core/governance/external-operation', () => ({
  assertExternalOperationBatchResumable: vi.fn(),
  runExternalOperation: vi.fn(async (_input, execute) => execute()),
}));

const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

describe('meeting-actuator', () => {
  const SCHEMA_PATH = path.join(
    pathResolver.rootDir(),
    'knowledge/product/schemas/meeting-action.schema.json'
  );

  it('normalizes the meeting bridge result envelope before audit and delivery', () => {
    expect(
      parseMeetingActionResult({
        status: 'success',
        action: 'status',
        platform: 'meet',
        join_backend: 'meeting-browser-driver',
        elapsed: 1.25,
      })
    ).toMatchObject({ status: 'success', action: 'status', elapsed: 1.25 });
  });

  it('rejects malformed bridge result fields and primitive roots', () => {
    expect(parseMeetingActionResult(null)).toBeUndefined();
    expect(parseMeetingActionResult({ status: 'ok' })).toBeUndefined();
    expect(
      parseMeetingActionResult({ status: 'success', platform: { host: 'evil' } })
    ).toBeUndefined();
    expect(parseMeetingActionResult({ status: 'success', partial_state: 'true' })).toBeUndefined();
    expect(parseMeetingActionResult({ status: 'success', elapsed: Number.NaN })).toBeUndefined();
  });

  it('uses foundation readers at the action and bridge JSON boundaries', () => {
    const source = safeReadFile(
      path.join(
        pathResolver.rootDir(),
        'libs/actuators/meeting-actuator/src/meeting-actuator-helpers.ts'
      ),
      { encoding: 'utf8' }
    ) as string;
    const sessionSource = safeReadFile(
      path.join(pathResolver.rootDir(), 'libs/actuators/meeting-actuator/src/meeting-session.ts'),
      { encoding: 'utf8' }
    ) as string;
    // Bridge envelope parsing lives in the session transport module;
    // CLI input parsing stays in the orchestration layer.
    expect(sessionSource).toContain("parseSafeJsonInput(normalized, 'meeting bridge result')");
    expect(source).toContain("readJson<unknown>(inputPath, { label: 'meeting action input' })");
    expect(source).not.toContain('handleAction(JSON.parse(inputContent))');
    expect(sessionSource).not.toContain('handleAction(JSON.parse(inputContent))');
  });

  it('rejects malformed typed action input after safe JSON parsing', () => {
    expect(() => parseMeetingActionInput([])).toThrow(/must be an object/);
    expect(() => parseMeetingActionInput({ action: 'explode', params: {} })).toThrow(
      /unknown action/
    );
    expect(() => parseMeetingActionInput({ action: 'join' })).toThrow(/params must be an object/);
    expect(parseMeetingActionInput({ action: 'pipeline', steps: [] })).toEqual({
      action: 'pipeline',
      steps: [],
    });
  });

  it('emits a join action that satisfies the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const action = {
      action: 'join',
      params: {
        platform: 'zoom',
        provider: 'zoom',
        provider_profile_id: 'meeting-operations-teams-pipeline-realtime',
        execution_profile_id: 'meeting-operations-teams-pipeline-realtime',
        url: 'https://example.zoom.us/j/9999999999',
        meeting_id: '9999999999',
      },
    };
    const valid = validate(action);
    expect(valid, JSON.stringify(validate.errors || [])).toBe(true);
  });

  it('emits a leave action that satisfies the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const action = { action: 'leave', params: { platform: 'auto' } };
    expect(validate(action), JSON.stringify(validate.errors || [])).toBe(true);
  });

  it('emits a listen action that satisfies the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const action = {
      action: 'listen',
      params: { platform: 'auto', duration_sec: 30 },
    };
    expect(validate(action), JSON.stringify(validate.errors || [])).toBe(true);
  });

  it('every example file in examples/ validates against the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const examplesDir = path.join(
      pathResolver.rootDir(),
      'libs/actuators/meeting-actuator/examples'
    );
    const failures: string[] = [];
    for (const entry of safeReaddir(examplesDir)) {
      if (!entry.endsWith('.json')) continue;
      const text = safeReadFile(path.join(examplesDir, entry), { encoding: 'utf8' }) as string;
      const parsed = JSON.parse(text);
      if (!validate(parsed)) {
        failures.push(`${entry}: ${JSON.stringify(validate.errors)}`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('rejects an action with an unknown action verb', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const bad = { action: 'levitate', params: { platform: 'zoom' } };
    expect(validate(bad)).toBe(false);
  });

  it('rejects an action with an unknown platform', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const validate = compileSchemaFromPath(ajv, SCHEMA_PATH);
    const bad = { action: 'join', params: { platform: 'discord', url: 'https://x' } };
    expect(validate(bad)).toBe(false);
  });

  it('dispatches meeting-derived records through the meeting pipeline owner', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [
        {
          type: 'apply',
          op: 'audit_speaker_fairness',
          params: { mission_id: 'MSN-MTG-PIPELINE-OWNER-001', export_as: 'fairness' },
        },
      ],
      context: {},
    });

    expect((result as any).status).toBe('succeeded');
    expect((result as any).context.fairness.total_items).toBe(0);
    expect((result as any).context.fairness.dominant_speaker).toBeNull();
  });

  it('rejects transcript paths outside the repository before reading them', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [
        {
          type: 'apply',
          op: 'extract_action_items',
          params: { transcript_path: '/tmp/external-meeting-transcript.txt' },
        },
      ],
    });

    const error = (result as any).results.find((entry: any) => entry.error)?.error || '';
    expect(error).toContain('[RESOURCE_PATH_SCOPE]');
  });

  it('rejects a directory transcript path before reading it', async () => {
    const fixtureDir = pathResolver.active(`shared/tmp/meeting-transcript-${process.pid}`);
    const transcriptDir = path.join(fixtureDir, 'transcript.txt');
    safeMkdir(transcriptDir, { recursive: true });

    try {
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'extract_action_items',
            params: { transcript_path: pathResolver.toRepoRelative(transcriptDir) },
          },
        ],
      });

      const error = result.results.find((entry) => entry.error)?.error || '';
      expect(error).toContain('[MEETING_RESOURCE_FILE]');
    } finally {
      safeRmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('normalizes a VTT transcript through the nested pipeline', async () => {
    const fixtureDir = pathResolver.active(`shared/tmp/meeting-normalize-${process.pid}`);
    const transcriptPath = path.join(fixtureDir, 'meeting.vtt');
    safeMkdir(fixtureDir, { recursive: true });
    safeWriteFile(
      transcriptPath,
      'WEBVTT\n\n00:00.000 --> 00:05.000\n<v Alice>Ship on Friday</v>\n',
      { encoding: 'utf8' }
    );

    try {
      const result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'normalize_transcript',
            params: {
              transcript_path: pathResolver.toRepoRelative(transcriptPath),
              export_as: 'normalized_transcript',
            },
          },
        ],
        context: {},
      });

      expect((result as any).status).toBe('succeeded');
      const normalized = (result as any).context.normalized_transcript;
      expect(normalized.format).toBe('vtt');
      expect(normalized.transcript).toContain('[00:00] Alice: Ship on Friday');
    } finally {
      safeRmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it('resolves the next calendar meeting target through the nested pipeline', async () => {
    const result = await handleAction({
      action: 'pipeline',
      steps: [
        {
          type: 'apply',
          op: 'resolve_next_target',
          params: {
            events: [
              {
                title: 'Weekly Sync',
                start: '2026-09-06T09:00:00+09:00',
                end: '2026-09-06T09:30:00+09:00',
                location: 'https://meet.google.com/abc-defg-hij',
              },
            ],
            now: '2026-09-06T08:59:00+09:00',
            export_as: 'meeting_target',
          },
        },
      ],
      context: {},
    });

    expect((result as any).status).toBe('succeeded');
    expect((result as any).context.meeting_target).toMatchObject({
      found: true,
      platform: 'meet',
      url: 'https://meet.google.com/abc-defg-hij',
    });
  });

  it('fails chrome-extension join closed with setup guidance when no extension is connected', async () => {
    // Recording consent is covered by the consent-gate suite; bypass it here.
    const savedSudo = process.env.KYBERION_SUDO;
    process.env.KYBERION_SUDO = 'true';
    let result: Awaited<ReturnType<typeof handleAction>>;
    try {
      result = await handleAction({
        action: 'pipeline',
        steps: [
          {
            type: 'apply',
            op: 'join',
            params: {
              url: 'https://meet.google.com/abc-defg-hij',
              platform: 'meet',
              join_backend: 'chrome-extension',
              duration_sec: 0,
              ws_port: 18779,
              join_timeout_sec: 2,
              export_as: 'join_result',
            },
          },
        ],
        context: {},
      });
    } finally {
      if (savedSudo === undefined) delete process.env.KYBERION_SUDO;
      else process.env.KYBERION_SUDO = savedSudo;
    }

    expect((result as any).status).toBe('succeeded');
    const joinResult = (result as any).context.join_result;
    expect(joinResult.status).toBe('error');
    expect(String(joinResult.message)).toMatch(/extension|token|connect/i);
  });
});

type PausedResult = {
  status: string;
  allowed?: boolean;
  human_actuation?: { kind: string; resume_command?: string };
};

describe('meeting-actuator voice-consent gate', () => {
  const FIX_MISSION = 'MSN-MEETING-CONSENT-FIXTURE-001';
  const ROOT = pathResolver.rootDir();
  const MISSION_DIR = path.join(ROOT, 'active/missions/confidential', FIX_MISSION);
  let savedMission: string | undefined;
  let savedSudo: string | undefined;
  let savedPersona: string | undefined;
  let savedTenant: string | undefined;

  const LEASE_ROOT = 'active/shared/tmp/vitest-meeting-actuator-speak-leases';
  const GATE_ROOT = 'active/shared/tmp/vitest-meeting-actuator-consent-gates';
  let activeLeaseId: string | undefined;
  /** A live `meeting-speak` lease for the fixture mission (one speaker per mission). */
  const speakLeaseId = (): string => {
    activeLeaseId ??= spawnMeetingSpeakLease({ mission_id: FIX_MISSION }).lease_id;
    return activeLeaseId;
  };

  beforeEach(() => {
    overrideOperatorGateRootForTests(GATE_ROOT);
    resetOperatorGateStoreForTests();
    overrideMeetingSpeakLeaseRootForTests(LEASE_ROOT);
    activeLeaseId = undefined;
    savedMission = process.env.MISSION_ID;
    savedSudo = process.env.KYBERION_SUDO;
    savedPersona = process.env.KYBERION_BASE_ROLE;
    savedTenant = process.env.KYBERION_TENANT;
    process.env.MISSION_ID = FIX_MISSION;
    process.env.KYBERION_BASE_ROLE = 'ecosystem_architect';
    delete process.env.KYBERION_SUDO;
    delete process.env.KYBERION_TENANT;
    safeMkdir(path.join(MISSION_DIR, 'evidence'), { recursive: true });
    safeWriteFile(
      path.join(MISSION_DIR, 'mission-state.json'),
      JSON.stringify({
        mission_id: FIX_MISSION,
        tier: 'confidential',
        org_role: 'ecosystem_architect',
      })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOperatorGateStoreForTests();
    overrideOperatorGateRootForTests(null);
    overrideMeetingSpeakLeaseRootForTests(null);
    try {
      safeRmSync(path.join(ROOT, GATE_ROOT), { recursive: true, force: true });
      safeRmSync(path.join(ROOT, LEASE_ROOT), { recursive: true, force: true });
      safeRmSync(MISSION_DIR, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (savedMission === undefined) delete process.env.MISSION_ID;
    else process.env.MISSION_ID = savedMission;
    if (savedSudo === undefined) delete process.env.KYBERION_SUDO;
    else process.env.KYBERION_SUDO = savedSudo;
    if (savedPersona === undefined) delete process.env.KYBERION_BASE_ROLE;
    else process.env.KYBERION_BASE_ROLE = savedPersona;
    if (savedTenant === undefined) delete process.env.KYBERION_TENANT;
    else process.env.KYBERION_TENANT = savedTenant;
  });

  it('pauses speak() (awaiting_human_actuation, not denied) when voice-consent.json is missing', async () => {
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
    });
    expect(result.status).toBe('awaiting_human_actuation');
    expect(result.message).toMatch(/voice-consent.json missing/);
    expect((result as PausedResult).human_actuation).toMatchObject({
      kind: 'voice_consent',
      resume_command: `pnpm meeting:consent grant --mission ${FIX_MISSION} --operator <handle>`,
    });
    expect(result.audit_event_id).toBeTruthy();
    expect((result as any).trace_persisted_path).toBeTruthy();
  });

  it('check_consent reports the missing-consent pause with its resume command', async () => {
    const { handleAction } = await import('./index.js');
    const result = (await handleAction({
      action: 'check_consent',
      params: { platform: 'auto' },
    })) as unknown as PausedResult;
    expect(result.status).toBe('awaiting_human_actuation');
    expect(result.allowed).toBe(false);
    expect(result.human_actuation?.kind).toBe('voice_consent');
  });

  it('denies speak() when consent != "granted"', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({ consent: 'pending' })
    );
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
    });
    expect(result.status).toBe('denied');
    expect(result.message).toMatch(/consent != 'granted'/);
  });

  it('denies speak() when consent is malformed', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({ consent: 'granted' })
    );
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
    });
    expect(result.status).toBe('denied');
    expect(result.message).toMatch(/malformed/);
  });

  it('denies speak() when consent is expired', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({
        consent: 'granted',
        mission_id: FIX_MISSION,
        operator_handle: 'operator',
        expires_at: '2026-01-01T00:00:00.000Z',
      })
    );
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
    });
    expect(result.status).toBe('denied');
    expect(result.message).toMatch(/expired/);
  });

  it('denies speak() when consent belongs to another tenant', async () => {
    // Keep this synthetic tenant's audit mirror out of live customer state.
    vi.spyOn(auditChain, 'record').mockReturnValue({ id: 'tenant-consent-denial' } as never);
    safeWriteFile(
      path.join(MISSION_DIR, 'mission-state.json'),
      JSON.stringify({
        mission_id: FIX_MISSION,
        tier: 'confidential',
        org_role: 'ecosystem_architect',
        tenant_slug: 'alpha-team',
      })
    );
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({
        consent: 'granted',
        mission_id: FIX_MISSION,
        operator_handle: 'operator',
        tenant_slug: 'beta-team',
      })
    );
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
    });
    expect(result.status).toBe('denied');
    expect(result.message).toMatch(/tenant_slug/);
  });

  it('pauses join/listen without recording consent but never gates leave', async () => {
    const { handleAction } = await import('./index.js');
    for (const action of [
      {
        action: 'join',
        params: {
          platform: 'auto',
          url: 'https://example.invalid/meeting',
          series_id: 'series-weekly',
        },
      },
      { action: 'listen', params: { platform: 'auto', duration_sec: 0 } },
    ] as const) {
      const result = await handleAction(action);
      expect(result.status).toBe('awaiting_human_actuation');
      expect(String(result.message)).toMatch(/recording consent missing/);
      expect((result as PausedResult).human_actuation).toMatchObject({
        kind: 'recording_consent',
        resume_command: `pnpm meeting:consent grant --mission ${FIX_MISSION} --operator <handle>`,
      });
      expect(result.audit_event_id).toBeTruthy();
    }
    const leave = await handleAction({ action: 'leave', params: { platform: 'auto' } });
    expect(leave.status).not.toBe('denied');
    expect(leave.status).not.toBe('awaiting_human_actuation');
  });

  it('allows join/listen once the mission grants recording consent', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({
        consent: 'granted',
        mission_id: FIX_MISSION,
        operator_handle: 'operator',
        granted_at: '2026-05-07T00:00:00.000Z',
      })
    );
    const { handleAction } = await import('./index.js');
    for (const action of [
      { action: 'join', params: { platform: 'auto', url: 'https://example.invalid/meeting' } },
      { action: 'listen', params: { platform: 'auto', duration_sec: 0 } },
    ] as const) {
      const result = await handleAction(action);
      expect(result.status).not.toBe('denied');
      expect(result.audit_event_id).toBeTruthy();
      expect((result as any).trace_persisted_path).toBeTruthy();
    }
  });

  it('listen uses its own mission_id param for recording consent when MISSION_ID is unset', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({
        consent: 'granted',
        mission_id: FIX_MISSION,
        operator_handle: 'operator',
        granted_at: '2026-05-07T00:00:00.000Z',
      })
    );
    delete process.env.MISSION_ID;
    const { handleAction } = await import('./index.js');
    const withoutMission = await handleAction({
      action: 'listen',
      params: { platform: 'auto', duration_sec: 0 },
    });
    expect(withoutMission.status).toBe('denied');
    const withMission = await handleAction({
      action: 'listen',
      params: { platform: 'auto', duration_sec: 0, mission_id: FIX_MISSION } as never,
    });
    expect(withMission.status).not.toBe('denied');
    // A step naming another mission than MISSION_ID is refused.
    process.env.MISSION_ID = 'MSN-OTHER-MISSION-001';
    const conflicting = await handleAction({
      action: 'listen',
      params: { platform: 'auto', duration_sec: 0, mission_id: FIX_MISSION } as never,
    });
    expect(conflicting.status).toBe('denied');
    expect(String(conflicting.message)).toMatch(/differs from MISSION_ID/);
  });

  describe('MEET-04 speak lease', () => {
    const grantConsent = () =>
      safeWriteFile(
        path.join(MISSION_DIR, 'evidence/voice-consent.json'),
        JSON.stringify({
          consent: 'granted',
          mission_id: FIX_MISSION,
          operator_handle: 'operator',
          granted_at: '2026-05-07T00:00:00.000Z',
        })
      );

    it('refuses speak() with no lease even when consent is granted (nothing reaches the bridge)', async () => {
      grantConsent();
      const record = vi
        .spyOn(auditChain, 'record')
        .mockReturnValue({ id: 'lease-denied' } as never);
      const { handleAction } = await import('./index.js');
      const secret = 'SPOKEN-PAYLOAD-MUST-NOT-LEAK';
      const result = await handleAction({
        action: 'speak',
        params: { platform: 'auto', text: secret },
      });
      expect(result.status).toBe('denied');
      expect(result.message).toMatch(/MEETING_SPEAK_LEASE_REQUIRED/);
      expect(result.message).not.toContain(secret);
      const entry = record.mock.calls
        .map((call) => call[0])
        .find((e) => e.action === 'meeting.speak_denied');
      expect(entry?.metadata).toMatchObject({ speech_chars: secret.length });
      expect(JSON.stringify(entry)).not.toContain(secret);
    });

    it.each(['planner', 'listener'])(
      'refuses the %s role even holding a live lease',
      async (role) => {
        grantConsent();
        const { handleAction } = await import('./index.js');
        const result = await handleAction({
          action: 'speak',
          params: {
            platform: 'auto',
            text: 'hello',
            speak_lease_id: speakLeaseId(),
            speaker_role: role,
          },
        });
        expect(result.status).toBe('denied');
        expect(result.message).toMatch(new RegExp(`MEETING_SPEAK_ROLE_DENIED.*${role}`));
      }
    );

    it('refuses a released lease and a lease spawned for another mission', async () => {
      grantConsent();
      const { handleAction } = await import('./index.js');
      const lease = spawnMeetingSpeakLease({ mission_id: FIX_MISSION });
      expect(releaseMeetingSpeakLease(lease.lease_id)).toBe(true);
      const released = await handleAction({
        action: 'speak',
        params: { platform: 'auto', text: 'hello', speak_lease_id: lease.lease_id },
      });
      expect(released.status).toBe('denied');
      expect(released.message).toMatch(/MEETING_SPEAK_LEASE_RELEASED/);

      const other = spawnMeetingSpeakLease({ mission_id: 'MSN-SOMEONE-ELSE-001' });
      const foreign = await handleAction({
        action: 'speak',
        params: { platform: 'auto', text: 'hello', speak_lease_id: other.lease_id },
      });
      expect(foreign.status).toBe('denied');
      expect(foreign.message).toMatch(/MEETING_SPEAK_LEASE_SCOPE/);
    });

    it('a live lease reaches the consent gate (still pauses without consent)', async () => {
      const { handleAction } = await import('./index.js');
      const result = await handleAction({
        action: 'speak',
        params: { platform: 'auto', text: 'hello', speak_lease_id: speakLeaseId() },
      });
      expect(result.status).toBe('awaiting_human_actuation');
    });
  });

  it('allows speak() after consent is granted and emits a meeting audit entry', async () => {
    safeWriteFile(
      path.join(MISSION_DIR, 'evidence/voice-consent.json'),
      JSON.stringify({
        consent: 'granted',
        mission_id: FIX_MISSION,
        operator_handle: 'operator',
        granted_at: '2026-05-07T00:00:00.000Z',
      })
    );

    const auditPath = path.join(
      ROOT,
      'active/shared/logs/audit',
      `audit-${new Date().toISOString().slice(0, 10)}.jsonl`
    );
    const before = safeExistsSync(auditPath) ? safeReadFile(auditPath, { encoding: 'utf8' }) : '';
    const { handleAction } = await import('./index.js');
    const result = await handleAction({
      action: 'speak',
      params: { platform: 'auto', text: 'hello world', speak_lease_id: speakLeaseId() },
    });

    expect(result.status).not.toBe('denied');
    expect(result.audit_event_id).toBeTruthy();

    const after = safeExistsSync(auditPath) ? safeReadFile(auditPath, { encoding: 'utf8' }) : '';
    expect(after).not.toBe(before);
    expect(after).toContain('meeting.speak');
    expect(after).toContain('voice-consent.json');
  });
});
