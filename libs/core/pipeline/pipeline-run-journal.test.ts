import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeMkdir, safeReadFile, safeRmSync, safeWriteFile } from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import { capturePipelineResumePolicyEnvironment } from './pipeline-resume-policy-env.js';
import {
  createPipelineRunJournal as createJournal,
  hashPipelineOutput,
  loadPipelineRunJournal,
  newPipelineRunId,
  pipelineRunJournalPath,
  pipelineJournalChannelSnapshot,
  readPipelineRunJournal,
} from './pipeline-run-journal.js';

const createdJournalPaths = new Set<string>();
function createPipelineRunJournal(...args: Parameters<typeof createJournal>) {
  const journal = createJournal(...args);
  createdJournalPaths.add(journal.path);
  return journal;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const file of createdJournalPaths) safeRmSync(file, { force: true });
  createdJournalPaths.clear();
});

describe('pipeline run journal', () => {
  it('captures runtime authority and overwrites caller-supplied authority claims', () => {
    vi.stubEnv('SYSTEM_ROLE', 'generation_schedule');
    try {
      const journal = createPipelineRunJournal(`test-${newPipelineRunId()}`, {
        pipeline_id: 'authority',
        input_path: 'pipelines/example.json',
        step_ids: [],
        execution_authority: {
          system_role: 'forged',
          mission_role: 'forged',
          base_role: 'forged',
          scope: { tier: 'personal' },
          nhi_id: 'forged',
          agent_id: 'forged',
          task_grants_path: 'forged',
          ...capturePipelineResumePolicyEnvironment(),
        },
      });
      expect(journal.state().started?.execution_authority).toMatchObject({
        system_role: 'generation_schedule',
      });
      expect(journal.state().started?.execution_authority?.mission_role).not.toBe('forged');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('records an empty mission role for a solo operator run', () => {
    vi.stubEnv('SYSTEM_ROLE', undefined);
    vi.stubEnv('MISSION_ROLE', undefined);
    vi.stubEnv('KYBERION_BASE_ROLE', 'sovereign');
    const originalEntrypoint = process.argv[1];
    process.argv[1] = '';
    try {
      const journal = createPipelineRunJournal(`test-${newPipelineRunId()}`, {
        pipeline_id: 'solo-operator',
        input_path: 'pipelines/example.json',
        step_ids: [],
      });
      expect(journal.state().started?.execution_authority?.mission_role).toBe('');
    } finally {
      process.argv[1] = originalEntrypoint;
    }
  });
  it('keeps protected library partitions inside the isolated runtime root in tests', () => {
    const scope = { tier: 'confidential' as const, tenantSlug: 'acme' };
    expect(pipelineRunJournalPath('isolated-run', undefined, scope)).toBe(
      pathResolver.shared('runtime/pipeline-library-runs/confidential/acme/isolated-run.jsonl')
    );
    expect(pipelineRunJournalPath('isolated-run', undefined, scope)).toContain('vitest-live');
  });
  it('rejects a duplicate run_started instead of replacing the original run identity', () => {
    const runId = `test-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'original',
      input_path: 'pipelines/example.json',
      step_ids: ['source'],
    });
    journal.append('run_started', {
      pipeline_id: 'forged',
      input_path: 'pipelines/other.json',
      step_ids: ['source'],
    });
    expect(() => loadPipelineRunJournal(runId)).toThrow(
      'run_started must be the single first event'
    );
  });

  it('records declared channel snapshots and restores completed nodes', () => {
    const runId = `test-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-test',
      input_path: 'pipelines/example.json',
      step_ids: ['source', 'sink'],
    });
    journal.append('node_completed', {
      step_id: 'source',
      output_channels_snapshot: { records: [{ id: 1 }] },
      control_state_snapshot: { __pipeline_route_next: 'sink' },
      output_hash: hashPipelineOutput({ records: [{ id: 1 }] }),
    });
    journal.append('run_finished', { status: 'succeeded' });

    const restored = loadPipelineRunJournal(runId);
    expect(restored.started?.pipeline_id).toBe('journal-test');
    expect(restored.completed_nodes.get('source')?.output_channels_snapshot).toEqual({
      records: [{ id: 1 }],
    });
    expect(restored.completed_nodes.get('source')?.control_state_snapshot).toEqual({
      __pipeline_route_next: 'sink',
    });
    expect(restored.finished?.status).toBe('succeeded');
    safeRmSync(journal.path);
  });

  it('records a sensitive channel only as a hash/length marker and re-runs it on resume', () => {
    const digest = { text: '*組織運営ダイジェスト* tenant-a 機密', status: 'attention' };
    const plain = pipelineJournalChannelSnapshot('organization_digest', {
      organization_digest: digest,
    });
    expect(plain).toEqual({ output_channels_snapshot: { organization_digest: digest } });
    const sensitive = pipelineJournalChannelSnapshot(
      'organization_digest',
      { organization_digest: digest },
      { sensitive: true }
    );
    expect(sensitive.redacted_channels).toEqual(['organization_digest']);
    expect(sensitive.output_channels_snapshot.organization_digest).toEqual({
      redacted: true,
      sha256: hashPipelineOutput(digest),
      length: expect.any(Number),
    });
    expect(JSON.stringify(sensitive)).not.toContain('機密');
    expect(pipelineJournalChannelSnapshot('missing', {}, { sensitive: true })).toEqual({
      output_channels_snapshot: {},
    });

    const runId = `test-sensitive-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-sensitive-test',
      input_path: 'pipelines/example.json',
      step_ids: ['build_digest'],
    });
    journal.append('node_completed', {
      step_id: 'build_digest',
      ...sensitive,
      output_hash: hashPipelineOutput(sensitive.output_channels_snapshot),
    });
    const restored = loadPipelineRunJournal(runId);
    expect(restored.completed_nodes.has('build_digest')).toBe(false);
    expect(safeReadFile(journal.path, { encoding: 'utf8' }) as string).not.toContain('機密');
    safeRmSync(journal.path);
  });

  it('fails closed on corrupt JSONL', () => {
    const runId = `test-corrupt-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-corrupt-test',
      input_path: 'pipelines/example.json',
      step_ids: ['source'],
    });
    safeWriteFile(journal.path, '{not-json}\n');
    expect(() => loadPipelineRunJournal(runId)).toThrow(/corrupt JSONL journal/);
    safeRmSync(journal.path);
  });

  it('fails closed on dangerous JSONL records', () => {
    const runId = `test-dangerous-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-dangerous-test',
      input_path: 'pipelines/example.json',
      step_ids: ['source'],
    });
    safeWriteFile(journal.path, '{"nested":{"constructor":{}}}\n');

    expect(() => loadPipelineRunJournal(runId)).toThrow(/corrupt JSONL journal/);
    safeRmSync(journal.path);
  });

  it('fails closed on a schema-invalid journal envelope', () => {
    const runId = `test-schema-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-schema-test',
      input_path: 'pipelines/example.json',
      step_ids: ['source'],
    });
    const existing = String(safeReadFile(journal.path, { encoding: 'utf8' }));
    safeWriteFile(
      journal.path,
      `${existing}${JSON.stringify({
        version: 3,
        sequence: 2,
        run_id: runId,
        event: 'run_finished',
        timestamp: '2026-08-16T06:00:00.000Z',
        payload: { status: 'succeeded' },
        unexpected: true,
      })}\n`
    );
    expect(() => loadPipelineRunJournal(runId)).toThrow(/Invalid catalog/);
    safeRmSync(journal.path);
  });

  it('rejects a journal path that is a directory', () => {
    const directoryPath = `${pathResolver.sharedTmp(`pipeline-journal-directory-${newPipelineRunId()}`)}.jsonl`;
    safeMkdir(directoryPath, { recursive: true });
    expect(() => readPipelineRunJournal(directoryPath)).toThrow(/regular file/);
    safeRmSync(directoryPath, { recursive: true, force: true });
  });

  it('rejects journal reads outside the repository boundary', () => {
    expect(() => readPipelineRunJournal('/tmp/kyberion-external-pipeline-run.jsonl')).toThrow(
      /RESOURCE_PATH_SCOPE/
    );
  });

  it('validates lifecycle payloads before appending them', () => {
    const runId = `test-contract-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-contract-test',
      input_path: 'pipelines/example.json',
      step_ids: ['source'],
    });
    const before = String(safeReadFile(journal.path, { encoding: 'utf8' }))
      .trim()
      .split('\n');

    expect(() => journal.append('node_completed', { step_id: 'source' })).toThrow();

    const after = String(safeReadFile(journal.path, { encoding: 'utf8' }))
      .trim()
      .split('\n');
    expect(after).toHaveLength(before.length);
    expect(journal.append('run_finished', { status: 'succeeded' }).sequence).toBe(2);
    safeRmSync(journal.path);
  });

  it('persists suspension and clears it on a process-boundary resume', () => {
    const runId = `test-suspended-${newPipelineRunId()}`;
    const journal = createPipelineRunJournal(runId, {
      pipeline_id: 'journal-suspended-test',
      input_path: 'pipelines/example.json',
      step_ids: ['judge', 'approval', 'sink'],
    });
    journal.append('run_suspended', {
      step_id: 'approval',
      approval_request_id: 'approval-1',
      storage_channel: 'pipeline-approval',
      on_timeout: 'deny',
      timeout_at: '2026-08-16T06:00:00.000Z',
    });
    expect(loadPipelineRunJournal(runId).suspended).toMatchObject({
      step_id: 'approval',
      approval_request_id: 'approval-1',
    });

    journal.append('run_resumed', { resumed_at: '2026-08-16T05:59:00.000Z' });
    expect(loadPipelineRunJournal(runId).suspended).toBeUndefined();
    safeRmSync(journal.path);
  });
});
