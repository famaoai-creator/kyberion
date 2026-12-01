import { describe, expect, it } from 'vitest';
import { safeReadFile } from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import { BOOLEAN_FLAGS, VALUE_FLAGS } from '@agent/core/mission/mission-types';

import { validateMissionStartCreateInput } from '../scripts/refactor/mission-controller-args.js';
import { extractMissionControllerPositionalArgs } from '../scripts/refactor/mission-cli-args.js';
import {
  resolveMissionTicketDispatchOptionsFromArgv,
  resolveMissionWorkItemDispatchOptionsFromArgv,
} from '../scripts/mission_controller.js';

describe('extractMissionControllerPositionalArgs', () => {
  it('accepts the harness argv shape without node/script prefixes', () => {
    expect(
      extractMissionControllerPositionalArgs([
        'create',
        'MSN-FIRST-WIN-SMOKE',
        '--tier',
        'personal',
        '--project-id',
        'PRJ-FIRST-WIN-SMOKE',
        '--project-path',
        'active/shared/tmp/first-win-lifecycle',
        '--project-relationship',
        'belongs_to',
        '--dry-run',
      ])
    ).toEqual(['create', 'MSN-FIRST-WIN-SMOKE']);
  });

  it('reports a Factory Project scope refusal during create preflight', () => {
    const args = ['create', 'MSN-FACTORY-PREFLIGHT', '--tier', 'public', '--factory-project-delivery'];
    expect(validateMissionStartCreateInput('create', 'MSN-FACTORY-PREFLIGHT', [...args, '--dry-run']))
      .toMatchObject({
        requiresFactoryProjectDelivery: true,
        preflight: {
          ready: false,
          issues: ['Factory Project delivery requires an exact confidential Project scope.'],
        },
      });
    expect(() => validateMissionStartCreateInput('create', 'MSN-FACTORY-PREFLIGHT', args))
      .toThrow('Factory Project delivery requires an exact confidential Project scope.');
  });

  it('skips persona and other value flags from positional args', () => {
    const argv = [
      'node',
      'scripts/mission_controller.ts',
      'create',
      'PDF-TO-PPTX-CONVERSION',
      'confidential',
      '--persona',
      'media_specialist',
      '--tenant-id',
      'tenant-a',
      '--vision-ref',
      '/customer/demo/my-vision.md',
      '--project-id',
      'proj-123',
    ];

    expect(extractMissionControllerPositionalArgs(argv)).toEqual([
      'create',
      'PDF-TO-PPTX-CONVERSION',
      'confidential',
    ]);
  });

  it('resolves dispatch ticket options from argv', () => {
    const argv = [
      'node',
      'scripts/mission_controller.ts',
      'dispatch-tickets',
      'MSN-123',
      '--ticket-targets',
      'workitem,github,jira',
      '--live-ticket-targets',
      'github',
      '--github-owner',
      'famaoai-creator',
      '--github-repo',
      'kyberion',
      '--jira-domain',
      'kyberion.atlassian.net',
      '--jira-project-key',
      'KYB',
    ];

    expect(resolveMissionTicketDispatchOptionsFromArgv(argv)).toEqual({
      targets: ['workitem', 'github', 'jira'],
      liveTargets: ['github'],
      github: {
        owner: 'famaoai-creator',
        repo: 'kyberion',
      },
      jira: {
        domain: 'kyberion.atlassian.net',
        projectKey: 'KYB',
      },
    });
  });

  it('rejects an unknown --flag instead of consuming it as a positional', () => {
    expect(() =>
      extractMissionControllerPositionalArgs([
        'record-evidence',
        'MSN-X',
        '--task',
        'alignment-requirements',
      ])
    ).toThrow(/unknown flag '--task'.*did you mean/);
  });

  it('names the closest known flag in the unknown-flag error', () => {
    expect(() =>
      extractMissionControllerPositionalArgs(['verify', 'MSN-X', 'verified', '--jsn'])
    ).toThrow(/unknown flag '--jsn' — did you mean '--json'/);
  });

  it('treats a bare -- as end-of-options: later --words stay positional', () => {
    expect(
      extractMissionControllerPositionalArgs(['checkpoint', 'MSN-X', '--', '--flag-ish', 'note'])
    ).toEqual(['checkpoint', 'MSN-X', '--flag-ish', 'note']);
  });

  it('dispatch flags are skipped as value flags, not leaked into positionals', () => {
    expect(
      extractMissionControllerPositionalArgs([
        'dispatch-tickets',
        'MSN-123',
        '--ticket-targets',
        'workitem,github',
        '--live-ticket-targets',
        'github',
        '--github-owner',
        'org',
        '--github-repo',
        'repo',
        '--jira-domain',
        'x.atlassian.net',
        '--jira-project-key',
        'KYB',
      ])
    ).toEqual(['dispatch-tickets', 'MSN-123']);
  });

  it('drift guard: every --flag read by mission CLI code is in the vocabulary', () => {
    const files = [
      'scripts/mission_controller.ts',
      ...[
        'mission-cli-args.ts',
        'mission-controller-args.ts',
        'mission-controller-router.ts',
        'mission-controller-routing-context.ts',
        'mission-controller-help.ts',
      ].map((name) => `scripts/refactor/${name}`),
      ...['cli-help.ts', 'cli-flag-parser.ts'].map((name) => `scripts/lib/cli/${name}`),
      ...['decided-by-args.ts', 'harness.ts', 'json-input.ts'].map((name) => `scripts/lib/${name}`),
    ];
    const source = files
      .filter((file) => {
        try {
          pathResolver.rootResolve(file);
          return true;
        } catch {
          return false;
        }
      })
      .map((file) => String(safeReadFile(pathResolver.rootResolve(file))))
      .join('\n');
    const getterPatterns = [
      /(?:getOptionValue|getValue|parseCsvOption|getAllowedOption|getAllowedCsvOption|getOptionalInteger|getOptional[A-Za-z]*)\s*\(\s*['"](--[a-z0-9-]+)['"]/g,
      /hasCliFlag\s*\([^,]+,\s*['"](--[a-z0-9-]+)['"]/g,
    ];
    const vocabulary = new Set([...BOOLEAN_FLAGS, ...VALUE_FLAGS]);
    const missing = new Set<string>();
    for (const pattern of getterPatterns) {
      for (const match of source.matchAll(pattern)) {
        if (!vocabulary.has(match[1]!)) missing.add(match[1]!);
      }
    }
    expect(
      [...missing].sort(),
      'flags read by mission CLI getters must be registered in BOOLEAN_FLAGS/VALUE_FLAGS — unregistered flags leak into positional args'
    ).toEqual([]);
  });

  it('resolves dispatch workitem options from argv', () => {
    const argv = [
      'node',
      'scripts/mission_controller.ts',
      'dispatch-workitems',
      'MSN-123',
      '--dispatch-mode',
      'subagent',
      '--dispatch-statuses',
      'ready,backlog',
      '--dispatch-sources',
      'local,github',
      '--dispatch-final-status',
      'done',
      '--dispatch-limit',
      '3',
    ];

    expect(resolveMissionWorkItemDispatchOptionsFromArgv(argv)).toEqual({
      mode: 'subagent',
      limit: 3,
      statuses: ['ready', 'backlog'],
      sources: ['local', 'github'],
      finalStatus: 'done',
    });
  });
});
