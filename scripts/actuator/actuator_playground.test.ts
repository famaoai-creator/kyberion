import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import * as discovery from '@agent/core/actuator/actuator-op-discovery';
import * as nodePath from 'node:path';
import {
  actuatorAcceptsPipeline,
  buildPipelineWrappedPayload,
  buildPlaygroundEmitNextSteps,
  buildPlaygroundPayload,
  buildSessionAdf,
  dedupePlaygroundOutput,
  dropLastPlaygroundStep,
  emitPlaygroundSessionAdf,
  evaluatePlaygroundDryRun,
  extractPlaygroundPrimaryError,
  listPlaygroundSessions,
  lookupDiscoveryOpKind,
  parsePlaygroundParams,
  readPlaygroundSession,
  recordPlaygroundStep,
  type PlaygroundSessionFile,
  resetPlaygroundSession,
  playgroundTenantFromPath,
  resolveActuatorDomain,
  resolvePlaygroundCapabilities,
  resolvePlaygroundParamsInput,
  resolvePlaygroundScratchLocation,
  runPlayground,
} from './actuator_playground.js';

describe('actuator playground JSON input boundary', () => {
  it('builds the canonical actuator payload for machine execution', () => {
    expect(buildPlaygroundPayload('send', { channel: 'slack', text: 'hello' })).toEqual({
      action: 'send',
      op: 'send',
      params: { channel: 'slack', text: 'hello' },
    });
  });

  it('accepts an object parameter payload without coercion', () => {
    expect(parsePlaygroundParams('{"count":2,"enabled":true}')).toEqual({
      count: 2,
      enabled: true,
    });
  });

  it.each(['[]', 'null', '"text"'])('rejects non-object parameters %s', (raw) => {
    expect(() => parsePlaygroundParams(raw)).toThrow('--params must be a JSON object');
  });

  it('keeps interactive output behind the injected printer boundary', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/actuator/actuator_playground.ts'))
    );

    expect(source).toContain('print?: Print');
    expect(source).not.toContain('console.log');
    expect(source).not.toContain('console.error');
  });

  it('evaluates the actuator dry-run contract without side effects', () => {
    expect(
      evaluatePlaygroundDryRun({
        actuatorId: 'secret-actuator',
        operation: 'get',
        payload: buildPlaygroundPayload('get', { service: 'slack', account: 'bot' }),
      })
    ).toMatchObject({
      ok: true,
      kind: 'capture',
      handler: 'capture',
      validated: true,
    });
    expect(
      evaluatePlaygroundDryRun({
        actuatorId: 'secret-actuator',
        operation: 'set',
        payload: buildPlaygroundPayload('set', { service: 'slack', account: 'bot' }),
      })
    ).toMatchObject({
      ok: true,
      kind: 'apply',
      handler: 'skipped',
      dry_run: true,
    });
  });

  it('invokes capture handlers under playground --dry-run and skips apply', async () => {
    const executeActuator = vi.fn(() => '{"status":"captured"}');
    const capture = await runPlayground(
      ['--actuator', 'secret-actuator', '--op', 'get', '--params', '{"service":"s","account":"a"}'],
      {
        dryRun: true,
        json: true,
        quiet: true,
        resolveExecutable: () => '/tmp/fake-secret-actuator.js',
        executeActuator,
      }
    );
    expect(executeActuator).toHaveBeenCalledWith(
      expect.objectContaining({ extraArgs: ['--dry-run'] })
    );
    expect(capture).toMatchObject({
      handler_invoked: true,
      kind: 'capture',
      mode: 'dry-run',
    });

    executeActuator.mockClear();
    const apply = await runPlayground(
      ['--actuator', 'secret-actuator', '--op', 'set', '--params', '{"service":"s","account":"a"}'],
      {
        dryRun: true,
        json: true,
        quiet: true,
        resolveExecutable: () => '/tmp/fake-secret-actuator.js',
        executeActuator,
      }
    );
    expect(executeActuator).not.toHaveBeenCalled();
    expect(apply).toMatchObject({
      handler: 'skipped',
      handler_invoked: false,
      kind: 'transform',
    });
  });

  it('rejects dangerous nested keys before actuator execution', () => {
    expect(() => parsePlaygroundParams('{"params":{"__proto__":{"polluted":true}}}')).toThrow(
      '--params contains a dangerous JSON key'
    );
  });

  it('loads --params from a repository file with the @path form', () => {
    const params = resolvePlaygroundParamsInput('@package.json');
    expect(params).toMatchObject({ name: 'kyberion' });
    expect(() => resolvePlaygroundParamsInput('@does/not/exist.json')).toThrow();
    expect(() => resolvePlaygroundParamsInput('@../../etc/passwd')).toThrow();
  });

  it('prints usage on --help without scanning actuators or prompting', async () => {
    const printed: unknown[] = [];
    const result = await runPlayground(['--help'], {
      print: (value) => printed.push(value),
      resolveExecutable: () => {
        throw new Error('must not resolve executables for --help');
      },
    });
    expect(result).toMatchObject({ ok: true, mode: 'help' });
    expect(String(printed[0])).toContain('Usage: pnpm playground');
    expect(String(printed[0])).toContain('--describe');
    expect(String(printed[0])).toContain('--params');
  });

  it('names the unknown --actuator instead of the generic machine-mode error', async () => {
    await expect(
      runPlayground(['--actuator', 'nonexistent', '--op', 'read'], {
        json: true,
        check: true,
      })
    ).rejects.toThrow("Unknown --actuator 'nonexistent'");
    await expect(
      runPlayground(['--actuator', 'nonexistent', '--op', 'read'], {
        json: true,
        check: true,
      })
    ).rejects.toThrow('file-actuator');
  });

  it('blocks live secret-actuator set with a value', async () => {
    await expect(
      runPlayground(
        [
          '--actuator',
          'secret-actuator',
          '--op',
          'set',
          '--params',
          '{"service":"s","account":"a","value":"secret"}',
        ],
        {
          json: true,
          quiet: true,
          resolveExecutable: () => '/tmp/fake-secret-actuator.js',
          executeActuator: vi.fn(() => '{"status":"ok"}'),
        }
      )
    ).rejects.toThrow(/PLAYGROUND_SECRET_SET_BLOCKED/);
  });
});

describe('actuator playground discovery merge and pipeline wrap', () => {
  it('reports the actual apply handler for live mutations', async () => {
    const result = await runPlayground(
      [
        '--actuator',
        'file-actuator',
        '--op',
        'write',
        '--params',
        '{"path":"active/shared/tmp/test.txt","content":"hello"}',
      ],
      {
        json: true,
        resolveExecutable: () => '/tmp/fake-file.js',
        executeActuator: () => '{"status":"succeeded"}',
      }
    );
    expect(result).toMatchObject({
      ok: true,
      kind: 'apply',
      handler: 'apply',
      handler_invoked: true,
    });
  });

  it('returns structured failure evidence when the actuator process fails', async () => {
    const result = await runPlayground(
      ['--actuator', 'browser-actuator', '--op', 'snapshot', '--params', '{}'],
      {
        json: true,
        resolveExecutable: () => '/tmp/fake-browser.js',
        executeActuator: () => {
          throw Object.assign(new Error('browser failed'), { stdout: '{"status":"failed"}' });
        },
      }
    );
    expect(result).toMatchObject({
      ok: false,
      handler_invoked: true,
      error: 'browser failed',
      stdout: '{"status":"failed"}',
    });
  });
  it('stops before execution when the discovery catalog cannot be loaded', async () => {
    const executeActuator = vi.fn();
    const loader = vi.spyOn(discovery, 'loadActuatorOpDiscoveryAtPath').mockImplementation(() => {
      throw new Error('Invalid catalog');
    });
    try {
      await expect(
        runPlayground(['--actuator', 'agent-actuator', '--op', 'snapshot', '--params', '{}'], {
          json: true,
          executeActuator,
        })
      ).rejects.toThrow('Invalid catalog');
      expect(executeActuator).not.toHaveBeenCalled();
    } finally {
      loader.mockRestore();
    }
  });
  it('describes an operation schema without invoking or resolving an executable', async () => {
    const executeActuator = vi.fn();
    const resolveExecutable = vi.fn();
    const result = await runPlayground(
      ['--actuator', 'file-actuator', '--op', 'read', '--describe'],
      { json: true, executeActuator, resolveExecutable }
    );
    expect(result).toMatchObject({ mode: 'describe', handler_invoked: false });
    expect(result?.actuators).toEqual([
      expect.objectContaining({
        ops: [expect.objectContaining({ op: 'read', input_schema: expect.any(Object) })],
      }),
    ]);
    expect(executeActuator).not.toHaveBeenCalled();
    expect(resolveExecutable).not.toHaveBeenCalled();
  });

  it('filters operation discovery and fails explicitly on unknown selections', async () => {
    const result = await runPlayground(
      ['--actuator', 'file-actuator', '--list', '--search', 'read'],
      { json: true }
    );
    expect(result?.actuators).toEqual([
      expect.objectContaining({
        ops: expect.arrayContaining([expect.objectContaining({ op: 'read' })]),
      }),
    ]);
    await expect(
      runPlayground(['--actuator', 'missing', '--list'], { json: true })
    ).rejects.toThrow('Unknown --actuator');
    await expect(
      runPlayground(['--actuator', 'file-actuator', '--op', 'missing', '--describe'], {
        json: true,
      })
    ).rejects.toThrow('Unknown --op');
    await expect(runPlayground(['--describe'], { json: true })).rejects.toThrow(
      '--describe requires'
    );
  });

  it.each([
    [['--emit-adf', 's1', '--check'], { check: true }, '--check has no effect with --emit-adf'],
    [['--emit-adf', 's1', '--record', 'other'], {}, '--record has no effect with --emit-adf'],
    [['--emit-adf', 's1', '--params', '{}'], {}, '--params has no effect with --emit-adf'],
    [['--sessions', '--record', 'x'], {}, '--record has no effect with --sessions'],
    [
      ['--sessions', '--record', 'x', '--drop-last'],
      {},
      '--record, --drop-last have no effect with --sessions',
    ],
    [['--show', 's1', '--emit-adf', 's1'], {}, '--show has no effect with --emit-adf'],
    [['--list', '--record', 'x'], {}, '--record has no effect with --list'],
    [['--describe', '--search', 'x'], {}, '--search has no effect with --describe'],
  ])('rejects silently-inert flag combos %j', async (argv, flags, message) => {
    await expect(runPlayground(argv as string[], { json: true, ...flags })).rejects.toThrow(
      message
    );
  });

  it('points bare --search at --list instead of --actuator/--op', async () => {
    await expect(runPlayground(['--search', 'diagnostics'], { json: true })).rejects.toThrow(
      '--search filters --list output — add --list'
    );
    // Execution-mode --search is equally inert and gets the same correction.
    await expect(
      runPlayground(['--search', 'read', '--actuator', 'file-actuator', '--op', 'read'], {
        json: true,
      })
    ).rejects.toThrow('--search filters --list output — add --list');
  });

  it('--list --search routes across surfaces: ops + kyberion commands + pipelines', async () => {
    const result = (await runPlayground(['--list', '--search', 'approvals'], {
      json: true,
    })) as {
      actuators: unknown[];
      commands: { command: string; run: string; description?: string }[];
      pipelines: { pipeline: string; run: string; source: string }[];
    };
    // A kyberion command match carries its run command — the caller can tell
    // "use a command" apart from "use an actuator op" without a second query.
    expect(result.commands.some((entry) => entry.run.startsWith('pnpm kyberion'))).toBe(true);
    // Pipeline matches name their source and how to run them; templates carry
    // a README hint rather than a dead `pnpm pipeline --input` path.
    const template = result.pipelines.find((entry) => entry.source === 'templates');
    if (template) expect(template.run).toContain('pipeline-templates/README.md');
    const direct = result.pipelines.find((entry) => entry.source === 'pipelines');
    if (direct) expect(direct.run).toContain('pnpm pipeline --input pipelines/');
  });

  it('--list --search returns empty sections, not missing keys, on no cross-surface match', async () => {
    const result = (await runPlayground(['--list', '--search', 'zzz-no-such-term-zzz'], {
      json: true,
    })) as { commands: unknown[]; pipelines: unknown[] };
    expect(result.commands).toEqual([]);
    expect(result.pipelines).toEqual([]);
  });

  it('plain --list omits the cross-surface sections entirely', async () => {
    const result = (await runPlayground(['--list'], { json: true })) as Record<string, unknown>;
    expect(result.commands).toBeUndefined();
    expect(result.pipelines).toBeUndefined();
  });

  it('rejects unknown flags before dispatch, suggesting near misses', async () => {
    const executeActuator = vi.fn(() => '{"status":"succeeded"}');
    // A typo'd safety flag must never silently downgrade to a live run.
    await expect(
      runPlayground(
        [
          '--actuator',
          'file-actuator',
          '--op',
          'read',
          '--params',
          '{"path":"package.json"}',
          '--chek',
        ],
        { json: true, executeActuator }
      )
    ).rejects.toThrow('unknown flag(s): --chek (did you mean --check?)');
    expect(executeActuator).not.toHaveBeenCalled();
    // Unknown flags are caught even under early-return verbs.
    await expect(
      runPlayground(['--emit-adf', 's1', '--deletgate'], { json: true })
    ).rejects.toThrow('unknown flag(s): --deletgate');
  });

  it('routes --delegated-trust (a pnpm pipeline flag) instead of calling it unknown', async () => {
    // Documented for the pipeline step — agents plausibly try it here; the
    // error names the right surface rather than dead-ending on "unknown".
    await expect(
      runPlayground(['--emit-adf', 's1', '--delegated-trust'], { json: true })
    ).rejects.toThrow('--delegated-trust belongs to `pnpm pipeline`');
  });

  it.each([
    [
      ['--actuator', 'file-actuator', '--op', 'read', '--params', '{"path":"p"}', '--name', 'x'],
      '--name applies to --emit-adf only',
    ],
    [
      ['--record', 'sess', '--actuator', 'file-actuator', '--op', 'read', '--out', 'f.json'],
      '--out applies to --emit-adf only',
    ],
    [
      ['--actuator', 'file-actuator', '--op', 'read', '--allow-unattended'],
      '--allow-unattended applies to --emit-adf only',
    ],
  ])('rejects emit-adf-only flags outside emit %j', async (argv, message) => {
    await expect(runPlayground(argv as string[], { json: true })).rejects.toThrow(message);
  });

  it('refuses the interactive wizard on non-TTY stdin', async () => {
    await expect(runPlayground([], { stdinIsTTY: false })).rejects.toThrow(
      'Interactive mode needs a terminal'
    );
    // --actuator without --op hits the op wizard — same guard, named fix.
    await expect(
      runPlayground(['--actuator', 'file-actuator'], { stdinIsTTY: false })
    ).rejects.toThrow('Interactive mode needs a terminal — pass --op explicitly');
  });

  it('rejects stray positional args instead of silently dropping them', async () => {
    const executeActuator = vi.fn(() => '{"status":"succeeded"}');
    await expect(
      runPlayground(
        [
          '--actuator',
          'file-actuator',
          '--op',
          'read',
          '--params',
          '{"path":"package.json"}',
          'stray-typo',
        ],
        { json: true, executeActuator }
      )
    ).rejects.toThrow('unexpected argument(s): stray-typo');
    expect(executeActuator).not.toHaveBeenCalled();
    // A token after a bare `--` separator is positional too.
    await expect(runPlayground(['--list', '--', 'extra'], { json: true })).rejects.toThrow(
      'unexpected argument(s): extra'
    );
  });

  it('rejects empty-string flag values naming the flag, not a phantom "true"', async () => {
    // Before: `--actuator ''` bound 'true' and errored "Unknown --actuator
    // 'true'" — the error misreported the rejected input.
    await expect(runPlayground(['--actuator', '', '--op', 'read'], { json: true })).rejects.toThrow(
      '--actuator given an empty value'
    );
    // `--flag=` form hits the same guard.
    await expect(runPlayground(['--list', '--search='], { json: true })).rejects.toThrow(
      '--search given an empty value'
    );
  });

  it('accepts GNU --flag=value syntax', async () => {
    const result = await runPlayground(['--list', '--search=browser', '--json'], { json: true });
    expect(result?.actuators).toEqual(
      expect.arrayContaining([expect.objectContaining({ actuator_id: 'browser-actuator' })])
    );
  });

  it('rejects a flag given twice with different values', async () => {
    const executeActuator = vi.fn(() => '{"status":"succeeded"}');
    await expect(
      runPlayground(
        [
          '--actuator',
          'file-actuator',
          '--op',
          'read',
          '--op',
          'stat',
          '--params',
          '{"path":"package.json"}',
        ],
        { json: true, executeActuator }
      )
    ).rejects.toThrow("--op given more than once with different values ('read', 'stat')");
    expect(executeActuator).not.toHaveBeenCalled();
    // Same-value repeats are idempotent, not conflicts.
    await expect(
      runPlayground(['--list', '--search', 'browser', '--search', 'browser'], { json: true })
    ).resolves.toBeDefined();
  });

  it('refuses session writes under --check/--dry-run instead of writing anyway', async () => {
    // Verified live before the fix: `--record s --reset --check` wiped the
    // session while claiming "--check runs are not recorded".
    for (const opts of [{ check: true }, { dryRun: true }] as const) {
      const safety = opts.check === true ? '--check' : '--dry-run';
      await expect(
        runPlayground(
          ['--record', 's1', '--reset', '--actuator', 'file-actuator', '--op', 'read'],
          { json: true, ...opts }
        )
      ).rejects.toThrow(`--reset write to session 's1' — they cannot run under ${safety}`);
      // Standalone --drop-last writes immediately — same guard.
      await expect(
        runPlayground(['--record', 's1', '--drop-last'], { json: true, ...opts })
      ).rejects.toThrow(`--drop-last write to session 's1' — they cannot run under ${safety}`);
    }
  });

  it('rejects --check + --dry-run instead of silently picking one', async () => {
    await expect(
      runPlayground(['--actuator', 'file-actuator', '--op', 'read', '--params', '{"path":"p"}'], {
        json: true,
        check: true,
        dryRun: true,
      })
    ).rejects.toThrow('--check and --dry-run select different preview modes — keep one.');
  });

  it('matches --search against description text, not only ids and op names', async () => {
    // 'diagnostics' appears in system-actuator's manifest description, not in
    // any op name — before this fix the search returned zero actuators.
    const result = await runPlayground(['--list', '--search', 'diagnostics'], { json: true });
    expect(result?.actuators).toEqual(
      expect.arrayContaining([expect.objectContaining({ actuator_id: 'system-actuator' })])
    );
    const empty = await runPlayground(['--list', '--search', 'qqq-no-such-token'], { json: true });
    expect(empty?.actuators).toEqual([]);
  });

  it('rejects missing fine-grained parameters before checking or executing a handler', async () => {
    const executeActuator = vi.fn();
    const args = ['--actuator', 'agent-actuator', '--op', 'snapshot', '--params', '{}'];
    const result = await runPlayground(args, { json: true, check: true, executeActuator });
    expect(result).toMatchObject({
      ok: false,
      validated: false,
      parameter_validation: 'authored-schema',
      handler_invoked: false,
    });
    // The check path carries the same --describe hint the live path throws.
    expect(String(result?.error)).toContain('--describe --json');
    await expect(runPlayground(args, { json: true, executeActuator })).rejects.toThrow(
      'Invalid parameters'
    );
    expect(executeActuator).not.toHaveBeenCalled();
  });

  it('requires an explicit fill value while preserving clear and secret inputs', async () => {
    const executeActuator = vi.fn();
    for (const params of [{ ref: '@e1' }, { ref: '@e1', secret_ref: '' }]) {
      const result = await runPlayground(
        ['--actuator', 'browser-actuator', '--op', 'fill_ref', '--params', JSON.stringify(params)],
        { json: true, check: true, executeActuator }
      );
      expect(result).toMatchObject({ ok: false, handler_invoked: false });
    }
    for (const params of [
      { ref: '@e1', text: '' },
      { ref: '@e1', secret_ref: 'TOKEN' },
      { ref: '@e1', classification: 'secret_ref', variable: { name: 'TOKEN' } },
    ]) {
      const result = await runPlayground(
        ['--actuator', 'browser-actuator', '--op', 'fill_ref', '--params', JSON.stringify(params)],
        { json: true, check: true, executeActuator }
      );
      expect(result).toMatchObject({ ok: true, handler_invoked: false });
    }
    expect(executeActuator).not.toHaveBeenCalled();
  });

  it('labels unavailable parameter validation honestly', () => {
    expect(
      evaluatePlaygroundDryRun({
        actuatorId: 'legacy',
        operation: 'read',
        payload: {},
        inputSchema: { 'x-kyberion-contract': 'legacy-open' },
      })
    ).toMatchObject({ parameter_validation: 'not-available' });
  });

  it('merges describeOps step ops into manifest capabilities', () => {
    const caps = resolvePlaygroundCapabilities(
      {
        actuator_id: 'file-actuator',
        version: '1.1.0',
        capabilities: [{ op: 'pipeline', platforms: [] }],
      },
      'file-actuator'
    );
    const ops = (caps || []).map((capability) => capability.op);
    expect(ops).toContain('pipeline');
    expect(ops).toContain('read');
  });

  it('wraps a single discovery op into the ADF one-step pipeline shape', () => {
    expect(buildPipelineWrappedPayload('read', { path: 'package.json' }, 'capture')).toEqual({
      action: 'pipeline',
      op: 'pipeline',
      steps: [{ type: 'capture', op: 'read', params: { path: 'package.json' } }],
      context: {},
      options: {},
    });
  });

  it('only wraps actuators that accept pipeline payloads', () => {
    expect(
      actuatorAcceptsPipeline({
        actuator_id: 'file-actuator',
        version: '1.1.0',
        capabilities: [{ op: 'pipeline', platforms: [] }],
      })
    ).toBe(true);
    expect(
      actuatorAcceptsPipeline({
        actuator_id: 'secret-actuator',
        version: '1.2.0',
        capabilities: [
          { op: 'get', platforms: [] },
          { op: 'set', platforms: [] },
        ],
      })
    ).toBe(false);
  });

  it('resolves discovery op kinds for wrapped payload typing', () => {
    expect(lookupDiscoveryOpKind('file-actuator', 'read', 'file-actuator')).toBe('capture');
    expect(lookupDiscoveryOpKind('file-actuator', 'no-such-op', 'file-actuator')).toBeNull();
  });
});

describe('actuator playground session recording → ADF emit', () => {
  // Per run: a fixed directory kept the recorded sessions of the last local
  // run, so the next one appended to them and saw the wrong step counts.
  const scratchDir = pathResolver.sharedTmp(`ky-playground-test-${randomUUID()}`);
  safeMkdir(scratchDir, { recursive: true });
  afterAll(() => safeRmSync(scratchDir, { recursive: true, force: true }));

  it('maps actuator ids to ADF domains', () => {
    expect(resolveActuatorDomain('browser-actuator')).toBe('browser');
    expect(resolveActuatorDomain('file-actuator')).toBe('file');
    expect(resolveActuatorDomain('meeting-browser-driver')).toBe('meeting-browser-driver');
  });

  it('records only successful live runs and emits a Typed Flow ADF', async () => {
    const executeActuator = vi.fn(() => '{"status":"ok"}');
    const args = (op: string, params: string) => [
      '--record',
      'e2e-flow',
      '--actuator',
      'file-actuator',
      '--op',
      op,
      '--params',
      params,
    ];
    const first = await runPlayground(args('read', '{"path":"package.json"}'), {
      json: true,
      quiet: true,
      scratchDir,
      resolveExecutable: () => '/tmp/fake-file.js',
      executeActuator,
    });
    expect(first).toMatchObject({ recorded: { session: 'e2e-flow', steps: 1 } });

    const second = await runPlayground(args('write', '{"path":"a.txt","content":"x"}'), {
      json: true,
      quiet: true,
      scratchDir,
      resolveExecutable: () => '/tmp/fake-file.js',
      executeActuator,
    });
    expect(second).toMatchObject({ recorded: { session: 'e2e-flow', steps: 2 } });

    const emitted = emitPlaygroundSessionAdf({ session: 'e2e-flow', scratchDir });
    expect(emitted.steps).toBe(2);
    expect(emitted.adf.action).toBe('pipeline');
    expect(emitted.adf.steps).toEqual([
      expect.objectContaining({ role: 'source', op: 'file:read' }),
      expect.objectContaining({ role: 'sink', op: 'file:write' }),
    ]);
    const onDisk = JSON.parse(String(safeReadFile(emitted.output_path)));
    expect(onDisk.pipeline_id).toBe('e2e-flow');
  });

  it('does not record dry-run executions', async () => {
    resetPlaygroundSession('dry-guard', scratchDir);
    await runPlayground(
      [
        '--record',
        'dry-guard',
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"package.json"}',
      ],
      {
        json: true,
        quiet: true,
        dryRun: true,
        scratchDir,
        resolveExecutable: () => '/tmp/fake-file.js',
        executeActuator: () => '{"status":"captured"}',
      }
    );
    expect(() => emitPlaygroundSessionAdf({ session: 'dry-guard', scratchDir })).toThrow(
      'has no recorded steps'
    );
  });

  it('records approval-gated stops as gated steps an egress ADF can assemble', async () => {
    resetPlaygroundSession('gated-flow', scratchDir);
    const result = await runPlayground(
      [
        '--record',
        'gated-flow',
        '--actuator',
        'browser-actuator',
        '--op',
        'goto',
        '--params',
        '{"url":"https://example.com"}',
      ],
      {
        json: true,
        quiet: true,
        scratchDir,
        resolveExecutable: () => '/tmp/fake-browser.js',
        executeActuator: () => {
          throw new Error(
            '[EXTERNAL_APPROVAL_REQUIRED] [HUMAN_REQUIRED] Human approval is required for this operation'
          );
        },
      }
    );
    // The run still fails — but the step is captured so --emit-adf can produce
    // an egress ADF without a successful live run ever having happened.
    expect(result.ok).toBe(false);
    expect(result.gated).toBe(true);
    expect(result).toMatchObject({ recorded: { session: 'gated-flow', steps: 1 } });

    const emitted = emitPlaygroundSessionAdf({ session: 'gated-flow', scratchDir });
    expect(emitted.gated_ops).toEqual(['browser:goto']);
    expect((emitted.adf as unknown as Record<string, unknown>)._gated_ops).toEqual([
      'browser:goto',
    ]);
    expect(emitted.adf.steps).toEqual([
      expect.objectContaining({ op: 'browser:goto', role: 'source' }),
    ]);
  });

  it('does not gated-record failures that are not approval boundaries', async () => {
    resetPlaygroundSession('crash-flow', scratchDir);
    const result = await runPlayground(
      [
        '--record',
        'crash-flow',
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"package.json"}',
      ],
      {
        json: true,
        quiet: true,
        scratchDir,
        resolveExecutable: () => '/tmp/fake-file.js',
        executeActuator: () => {
          throw new Error('ENOENT: no such file');
        },
      }
    );
    expect(result.ok).toBe(false);
    expect(result.recorded).toBeUndefined();
    expect(() => emitPlaygroundSessionAdf({ session: 'crash-flow', scratchDir })).toThrow(
      'has no recorded steps'
    );
  });

  it('redacts sensitive params into placeholders on emit', () => {
    resetPlaygroundSession('secrets-flow', scratchDir);
    recordPlaygroundStep(
      'secrets-flow',
      {
        actuator_id: 'browser-actuator',
        domain: 'browser',
        op: 'goto',
        kind: 'capture',
        params: { url: 'https://example.com', api_key: 'abc123' },
      },
      scratchDir
    );
    const { adf, redacted_keys } = buildSessionAdf(
      JSON.parse(String(safeReadFile(nodePath.join(scratchDir, 'sessions', 'secrets-flow.json'))))
    );
    expect(redacted_keys).toEqual(['api_key']);
    expect(adf.steps[0].params.api_key).toBe('{{api_key}}');
    expect(adf.steps[0].params.url).toBe('https://example.com');
    expect(adf.session_id).toBe('secrets-flow');
  });

  it('masks secret-named param values at rest — the session file never holds cleartext', () => {
    resetPlaygroundSession('at-rest-flow', scratchDir);
    recordPlaygroundStep(
      'at-rest-flow',
      {
        actuator_id: 'http-actuator',
        domain: 'http',
        op: 'request',
        kind: 'mutate',
        params: { url: 'https://api.example.com', api_key: 'abc123', nested: { token: 'tok' } },
      },
      scratchDir
    );
    const file = JSON.parse(
      String(safeReadFile(nodePath.join(scratchDir, 'sessions', 'at-rest-flow.json')))
    ) as PlaygroundSessionFile;
    const stepParams = file.steps[0]!.params as {
      url: string;
      api_key: string;
      nested: { token: string };
    };
    expect(stepParams.api_key).toBe('{{api_key}}');
    expect(stepParams.nested.token).toBe('{{token}}');
    expect(stepParams.url).toBe('https://api.example.com');
    // Emit stays byte-identical: re-sanitizing the masked file yields the
    // same placeholders and redacted_keys as sanitizing cleartext.
    const { adf, redacted_keys } = buildSessionAdf(file);
    expect(redacted_keys).toEqual(['api_key', 'token']);
    expect(adf.steps[0]!.params.api_key).toBe('{{api_key}}');
    expect((adf.steps[0]!.params.nested as { token: string }).token).toBe('{{token}}');
  });

  it('--show masks cleartext secrets left over from pre-masking sessions', async () => {
    const sessionPath = nodePath.join(scratchDir, 'sessions', 'legacy-leak.json');
    safeMkdir(nodePath.dirname(sessionPath), { recursive: true });
    safeWriteFile(
      sessionPath,
      JSON.stringify({
        session: 'legacy-leak',
        created_at: '2026-01-01T00:00:00.000Z',
        steps: [
          {
            id: 'step-1-request',
            actuator_id: 'http-actuator',
            domain: 'http',
            op: 'request',
            kind: 'mutate',
            params: { url: 'https://api.example.com', api_key: 'hunter2' },
            recorded_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      })
    );
    const result = await runPlayground(['--show', 'legacy-leak'], {
      print: () => {},
      scratchDir,
      json: true,
    });
    const step = (result as { steps: { params: Record<string, unknown> }[] }).steps[0];
    expect(step.params.api_key).toBe('{{api_key}}');
    expect(step.params.url).toBe('https://api.example.com');
  });

  it('--drop-last masks the removed step params in its result', async () => {
    resetPlaygroundSession('drop-leak', scratchDir);
    recordPlaygroundStep(
      'drop-leak',
      {
        actuator_id: 'http-actuator',
        domain: 'http',
        op: 'request',
        kind: 'mutate',
        params: { api_key: 'hunter2' },
      },
      scratchDir
    );
    const result = await runPlayground(['--record', 'drop-leak', '--drop-last'], {
      print: () => {},
      scratchDir,
      json: true,
    });
    expect(
      (result as { removed: { params: Record<string, unknown> } }).removed.params.api_key
    ).toBe('{{api_key}}');
  });

  it('emits via the CLI boundary and prints the verified-evidence run card', async () => {
    resetPlaygroundSession('cli-flow', scratchDir);
    recordPlaygroundStep(
      'cli-flow',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const printed: unknown[] = [];
    const result = await runPlayground(['--emit-adf', 'cli-flow', '--name', 'cli-flow-pipe'], {
      print: (value) => printed.push(value),
      scratchDir,
      findTrustApproval: () => null,
      evaluateTrustDelegation: () => null,
      resolveExecutable: () => {
        throw new Error('emit must not resolve executables');
      },
    });
    expect(result).toMatchObject({ ok: true, mode: 'emit-adf', steps: 1 });
    const outPath = nodePath.join(scratchDir, 'cli-flow.adf.json');
    expect(safeExistsSync(outPath)).toBe(true);
    const adf = JSON.parse(String(safeReadFile(outPath)));
    expect(adf.pipeline_id).toBe('cli-flow-pipe');
    // The promote command requires the engine run id of this exact draft —
    // the card walks project-trust → run → promote instead of the dead
    // bare-promote hint the playground used to print.
    const steps = result?.next_steps as string[];
    expect(steps[0]).toContain('project-trust request');
    expect(steps[2]).toContain('pnpm pipeline --input');
    expect(steps[2]).toContain('--project-trust-approval');
    expect(steps[3]).toContain('pipeline:promote');
    expect(steps[3]).toContain('--run <run-id>');
    expect(String(printed.at(-1))).toContain('pipeline:promote');
  });

  it('shortens the run card when a valid approval already exists', async () => {
    resetPlaygroundSession('approved-flow', scratchDir);
    recordPlaygroundStep(
      'approved-flow',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const result = await runPlayground(['--emit-adf', 'approved-flow'], {
      json: true,
      scratchDir,
      findTrustApproval: () => 'req-123',
      evaluateTrustDelegation: () => {
        throw new Error('must not probe charters when an approval already exists');
      },
    });
    const steps = result?.next_steps as string[];
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain('--project-trust-approval req-123');
    expect(steps[1]).toContain('--run <run-id>');
  });

  it('opens a project-trust request with --request-trust and prints its id', async () => {
    resetPlaygroundSession('trust-flow', scratchDir);
    recordPlaygroundStep(
      'trust-flow',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const requestTrustApproval = vi.fn(() => ({
      id: 'req-999',
      storageChannel: 'project-trust',
    }));
    const result = await runPlayground(['--emit-adf', 'trust-flow', '--request-trust'], {
      json: true,
      scratchDir,
      requestTrustApproval,
      findTrustApproval: () => {
        throw new Error('must not probe approvals when --request-trust is given');
      },
    });
    expect(requestTrustApproval).toHaveBeenCalledWith(
      expect.stringContaining('trust-flow.adf.json'),
      { allowUnattended: false }
    );
    expect(result).toMatchObject({ trust_request_id: 'req-999' });
    const steps = result?.next_steps as string[];
    expect(steps[0]).toContain('approvals --approve req-999');
    expect(steps[1]).toContain('--project-trust-approval req-999');
    expect(steps[1]).toContain('binds to terminal runs only');
  });

  it('passes --allow-unattended into the trust request and says the card covers it', async () => {
    resetPlaygroundSession('trust-flow-unattended', scratchDir);
    recordPlaygroundStep(
      'trust-flow-unattended',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const requestTrustApproval = vi.fn(() => ({
      id: 'req-1000',
      storageChannel: 'project-trust',
    }));
    const result = await runPlayground(
      ['--emit-adf', 'trust-flow-unattended', '--request-trust', '--allow-unattended'],
      { json: true, scratchDir, requestTrustApproval, findTrustApproval: () => null }
    );
    expect(requestTrustApproval).toHaveBeenCalledWith(expect.any(String), {
      allowUnattended: true,
    });
    const steps = result?.next_steps as string[];
    expect(steps[1]).toContain('covers unattended runs');
  });

  it('rejects --allow-unattended without --request-trust', async () => {
    resetPlaygroundSession('unattended-alone', scratchDir);
    recordPlaygroundStep(
      'unattended-alone',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    await expect(
      runPlayground(['--emit-adf', 'unattended-alone', '--allow-unattended'], {
        json: true,
        scratchDir,
      })
    ).rejects.toThrow('--allow-unattended requires --request-trust');
  });

  it('prints the delegated run when a charter covers the trust grant', async () => {
    resetPlaygroundSession('delegated-flow', scratchDir);
    recordPlaygroundStep(
      'delegated-flow',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const result = await runPlayground(['--emit-adf', 'delegated-flow'], {
      json: true,
      scratchDir,
      findTrustApproval: () => null,
      evaluateTrustDelegation: () => ({ delegatedScope: 'tenant:acme', charterId: 'chr-7' }),
    });
    expect(result).toMatchObject({ delegated_scope: 'tenant:acme', delegated_charter_id: 'chr-7' });
    const steps = result?.next_steps as string[];
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain('--delegated-trust tenant:acme');
    expect(steps[1]).toContain('--run <run-id>');
  });

  it('fills redacted placeholders into the run context hint', () => {
    const steps = buildPlaygroundEmitNextSteps({
      adfRepoPath: 'active/shared/tmp/x.adf.json',
      redactedKeys: ['api_key'],
      trustRequestId: 'req-1',
    });
    expect(steps[0]).toContain(`--context '{"api_key":"<value>"}'`);
    expect(steps.at(-1)).toContain('--source-is-public');
    const delegated = buildPlaygroundEmitNextSteps({
      adfRepoPath: 'active/shared/tmp/x.adf.json',
      redactedKeys: [],
      delegatedScope: 'person',
    });
    expect(delegated[0]).toContain('--delegated-trust person');
  });

  it('routes playground scratch to the active scope partition', () => {
    const scopeFile = pathResolver.sharedTmp(`playground-scope-${randomUUID()}.env`);
    safeMkdir(nodePath.dirname(scopeFile), { recursive: true });
    safeWriteFile(
      scopeFile,
      [
        'KYBERION_TIER=confidential',
        'KYBERION_TENANT=acme-corp',
        'KYBERION_ORGANIZATION_ID=',
        'KYBERION_PROJECT_ID=',
        'MISSION_ID=',
        'KYBERION_TASK_ID=',
        '',
      ].join('\n')
    );
    const previous = process.env.KYBERION_SCOPE_ENV_PATH;
    process.env.KYBERION_SCOPE_ENV_PATH = scopeFile;
    try {
      const located = resolvePlaygroundScratchLocation();
      expect(located.tier).toBe('confidential');
      expect(located.tenant).toBe('acme-corp');
      expect(located.repoPath).toBe('active/shared/tmp/confidential/acme-corp/actuator-playground');
      expect(
        playgroundTenantFromPath(
          'active/shared/tmp/confidential/acme-corp/actuator-playground/demo.adf.json'
        )
      ).toBe('acme-corp');
      const promote = buildPlaygroundEmitNextSteps({
        adfRepoPath: 'active/shared/tmp/confidential/acme-corp/actuator-playground/demo.adf.json',
        redactedKeys: [],
        trustRequestId: 'req-9',
        trustRequested: true,
      });
      expect(promote[0]).toContain('approvals --approve req-9');
      expect(promote.at(-1)).toContain('--tenant acme-corp');
      expect(promote.at(-1)).not.toContain('--source-is-public');
    } finally {
      if (previous === undefined) delete process.env.KYBERION_SCOPE_ENV_PATH;
      else process.env.KYBERION_SCOPE_ENV_PATH = previous;
      safeRmSync(scopeFile, { force: true });
    }
  });

  it('lists and shows recorded sessions', async () => {
    resetPlaygroundSession('inspect-me', scratchDir);
    recordPlaygroundStep(
      'inspect-me',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: { path: 'package.json' },
      },
      scratchDir
    );
    const listed = await runPlayground(['--sessions'], { json: true, scratchDir });
    expect(listed?.sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ session: 'inspect-me', steps: 1 })])
    );
    const shown = await runPlayground(['--show', 'inspect-me'], { json: true, scratchDir });
    expect(shown).toMatchObject({ mode: 'show', session: 'inspect-me' });
    expect((shown?.steps as unknown[]).length).toBe(1);
    await expect(runPlayground(['--show'], { json: true, scratchDir })).rejects.toThrow(
      '--show requires a session name'
    );
    await expect(runPlayground(['--show', 'no-such'], { json: true, scratchDir })).rejects.toThrow(
      'has no recorded steps'
    );
  });

  it('marks sessions containing gated steps in --sessions', async () => {
    resetPlaygroundSession('gated-listed', scratchDir);
    recordPlaygroundStep(
      'gated-listed',
      {
        actuator_id: 'browser-actuator',
        domain: 'browser',
        op: 'goto',
        kind: 'capture',
        params: { url: 'https://example.com' },
        gated: true,
      },
      scratchDir
    );
    const listed = await runPlayground(['--sessions'], { json: true, scratchDir });
    expect(listed?.sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ session: 'gated-listed', gated: 1 })])
    );
  });

  it('reports a corrupt session file instead of misreading it as empty', async () => {
    const corruptPath = nodePath.join(scratchDir, 'sessions', 'broken-file.json');
    safeWriteFile(corruptPath, '{not valid json');
    await expect(
      runPlayground(['--show', 'broken-file'], { json: true, scratchDir })
    ).rejects.toThrow('unreadable/corrupt');
    const listed = await runPlayground(['--sessions'], { json: true, scratchDir });
    expect(listed?.sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ session: 'broken-file', corrupt: true })])
    );
    safeRmSync(corruptPath, { force: true });
  });

  it('repairs a corrupt session with --reset instead of failing on it', async () => {
    const corruptPath = nodePath.join(scratchDir, 'sessions', 'broken-reset.json');
    safeWriteFile(corruptPath, '{nope');
    const executeActuator = vi.fn(() => '{"status":"succeeded"}');
    // --reset is a session write and refuses to hide under --check — a real
    // (mocked) run is the honest way to exercise the repair path.
    await runPlayground(
      [
        '--record',
        'broken-reset',
        '--reset',
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"package.json"}',
      ],
      {
        json: true,
        executeActuator,
        resolveExecutable: () => '/tmp/fake-file.js',
        scratchDir,
      }
    );
    // The reset cleared the corrupt file; the live run then recorded its step.
    expect(readPlaygroundSession('broken-reset', scratchDir).steps).toHaveLength(1);
    expect(executeActuator).toHaveBeenCalled();
    safeRmSync(corruptPath, { force: true });
  });

  it('notes when --record is silently dropped by a failed live run', async () => {
    const executeActuator = vi.fn(() => {
      const err = new Error('File not found: /x') as Error & {
        stdout?: string;
        stderr?: string;
      };
      err.stdout = '{"status":"failed","results":[{"op":"read","status":"failed"}]}';
      err.stderr = '[file] Step failed (read): File not found: /x';
      throw err;
    });
    const result = await runPlayground(
      [
        '--record',
        'r9fail',
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"missing.txt"}',
      ],
      {
        json: true,
        executeActuator,
        resolveExecutable: () => '/tmp/fake-file.js',
        scratchDir,
      }
    );
    expect(result?.ok).toBe(false);
    // Before: the flag vanished with no trace — no session file, no note.
    expect(result?.record_skipped).toBe("--record 'r9fail' ignored: failed runs are not recorded.");
    expect(readPlaygroundSession('r9fail', scratchDir).steps).toHaveLength(0);
  });

  it('notes when --record is ignored under --check or --dry-run', async () => {
    const executeActuator = vi.fn(() => '{"status":"succeeded"}');
    const checked = await runPlayground(
      [
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"package.json"}',
        '--record',
        'check-rec',
      ],
      {
        json: true,
        check: true,
        executeActuator,
        resolveExecutable: () => '/tmp/fake-file.js',
        scratchDir,
      }
    );
    expect(String(checked?.record_skipped)).toContain('not recorded');
    const dryRan = await runPlayground(
      [
        '--actuator',
        'file-actuator',
        '--op',
        'read',
        '--params',
        '{"path":"package.json"}',
        '--record',
        'dry-rec',
      ],
      {
        json: true,
        dryRun: true,
        executeActuator,
        resolveExecutable: () => '/tmp/fake-file.js',
        scratchDir,
      }
    );
    expect(String(dryRan?.record_skipped)).toContain('not recorded');
    // Nothing landed in the session files.
    expect(() => readPlaygroundSession('check-rec', scratchDir).steps.length).not.toThrow();
    expect(readPlaygroundSession('check-rec', scratchDir).steps).toHaveLength(0);
  });

  it('collapses repeated child output and extracts one primary diagnostic', () => {
    const diag = '[EXTERNAL_APPROVAL_REQUIRED] [HUMAN_REQUIRED] no human | next: decide outside';
    const stderr = [
      '[INFO] launching',
      `[ERROR] Step failed (goto): ${diag}`,
      `[act] handleAction failed: ${diag}`,
      `[act] handleAction failed: ${diag}`,
    ].join('\n');
    const deduped = dedupePlaygroundOutput(stderr);
    expect(deduped.split('handleAction failed')).toHaveLength(2);
    const primary = extractPlaygroundPrimaryError(`Command failed: node x\n${stderr}`);
    expect(primary).toContain('[HUMAN_REQUIRED]');
    expect(primary).toContain('| next:');
    const nonBoundary = extractPlaygroundPrimaryError('Command failed\nsome other error');
    expect(nonBoundary).toBe('Command failed');
  });

  it('drops the last recorded step standalone and as a run replacement', async () => {
    resetPlaygroundSession('drop-flow', scratchDir);
    for (const op of ['read', 'write']) {
      recordPlaygroundStep(
        'drop-flow',
        {
          actuator_id: 'file-actuator',
          domain: 'file',
          op,
          kind: 'capture',
          params: {},
        },
        scratchDir
      );
    }
    const dropped = await runPlayground(['--record', 'drop-flow', '--drop-last'], {
      json: true,
      scratchDir,
    });
    expect(dropped).toMatchObject({ mode: 'drop-last', remaining: 1 });
    expect((dropped?.removed as { op: string }).op).toBe('write');

    // A --drop-last run records the replacement only on success.
    const replaced = await runPlayground(
      [
        '--record',
        'drop-flow',
        '--drop-last',
        '--actuator',
        'file-actuator',
        '--op',
        'exists',
        '--params',
        '{"path":"package.json"}',
      ],
      {
        json: true,
        quiet: true,
        scratchDir,
        resolveExecutable: () => '/tmp/fake-file.js',
        executeActuator: () => '{"status":"ok"}',
      }
    );
    expect(replaced).toMatchObject({ recorded: { session: 'drop-flow', steps: 1 } });
    const session = readPlaygroundSession('drop-flow', scratchDir);
    expect(session.steps.map((step) => step.op)).toEqual(['exists']);
  });

  it('keeps the original step when a --drop-last replacement run fails', async () => {
    resetPlaygroundSession('drop-fail', scratchDir);
    recordPlaygroundStep(
      'drop-fail',
      {
        actuator_id: 'file-actuator',
        domain: 'file',
        op: 'read',
        kind: 'capture',
        params: {},
      },
      scratchDir
    );
    await runPlayground(
      [
        '--record',
        'drop-fail',
        '--drop-last',
        '--actuator',
        'file-actuator',
        '--op',
        'write',
        '--params',
        '{"path":"active/shared/tmp/x.txt","content":"y"}',
      ],
      {
        json: true,
        quiet: true,
        scratchDir,
        resolveExecutable: () => '/tmp/fake-file.js',
        executeActuator: () => {
          throw new Error('run failed');
        },
      }
    );
    expect(readPlaygroundSession('drop-fail', scratchDir).steps.map((s) => s.op)).toEqual(['read']);
  });

  it('rejects malformed session flags early', async () => {
    await expect(runPlayground(['--emit-adf'], { json: true, scratchDir })).rejects.toThrow(
      '--emit-adf requires a session name'
    );
    await expect(
      runPlayground(['--reset', '--actuator', 'file-actuator', '--op', 'read'], {
        json: true,
        scratchDir,
      })
    ).rejects.toThrow('--reset requires --record');
    await expect(runPlayground(['--drop-last'], { json: true, scratchDir })).rejects.toThrow(
      '--drop-last requires --record'
    );
    await expect(
      runPlayground(['--request-trust', '--actuator', 'file-actuator', '--op', 'read'], {
        json: true,
        scratchDir,
      })
    ).rejects.toThrow('--request-trust requires --emit-adf');
    await expect(
      runPlayground(['--emit-adf', 'bad name!'], { json: true, scratchDir })
    ).rejects.toThrow('Invalid session name');
    await expect(
      runPlayground(['--record', 'empty-session', '--drop-last'], { json: true, scratchDir })
    ).rejects.toThrow('has no recorded steps to drop');
  });
});
