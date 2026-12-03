import * as budgets from './project/project_delivery_settlement.js';
import { describe, expect, it, vi } from 'vitest';
import { pathResolver, safeReadFile } from '@agent/core';
import { main, parseProjectMetadata } from './project_controller.js';

describe('project controller resource boundaries', () => {
  it('rejects unsupported lifecycle flags and missing values before changing state', async () => {
    for (const args of [
      ['track', 'archive', 'TRK-NONEXISTENT', '--dry-run'],
      ['track', 'pause', 'TRK-NONEXISTENT', '--statuz', 'active'],
      ['track', 'update', 'TRK-NONEXISTENT', '--name'],
      ['restore', 'PRJ-NONEXISTENT', '--reason'],
      ['track', 'update', 'TRK-NONEXISTENT', '--name', 'New', '--reason', 'Reason'],
      ['create', '--statsu', 'active'],
      ['track', 'create', '--track-id'],
      ['reconcile', '--bogus'],
      ['bootstrap', '--project-id', 'PRJ-NONEXISTENT', '--dry-run'],
      ['show', 'PRJ-NONEXISTENT', '--statuz'],
    ]) {
      await expect(main(args, () => undefined)).rejects.toThrow(
        /Unknown option|requires a value|requires a track lifecycle command/
      );
    }
  });
  it('routes delivery-budget through the scoped read-only budget facade', async () => {
    const summary = {
      currency: 'JPY',
      unsettled_commitment_minor: '200',
      settled_minor: '300',
      remaining_minor: '500',
    };
    const read = vi.spyOn(budgets, 'readManagedProjectDeliveryBudget').mockResolvedValue(summary);
    const output: unknown[] = [];
    try {
      await main(
        ['delivery-budget', 'PRJ-A', '--tenant-slug', 'acme', '--organization-id', 'ORG-A'],
        (value) => output.push(value)
      );
      expect(read).toHaveBeenCalledExactlyOnceWith({
        project_id: 'PRJ-A',
        tenant_slug: 'acme',
        organization_id: 'ORG-A',
      });
      expect(output).toHaveLength(1);
      expect(JSON.parse(String(output[0]))).toEqual(summary);
      await expect(
        main([
          'delivery-budget',
          'PRJ-A',
          '--tenant-slug',
          'acme',
          '--organization-id',
          'ORG-A',
          '--apply',
        ])
      ).rejects.toThrow('Unknown option');
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
  });

  it.each(['archive', 'restore'])('resolves the target for %s previews', async (command) => {
    await expect(main([command, 'PRJ-NONEXISTENT', '--dry-run'], () => undefined)).rejects.toThrow(
      'Project not found'
    );
  });
  it.each(['create', 'bootstrap'])('requires a plan before project %s', async (command) => {
    await expect(
      main(
        [
          command,
          '--project-id',
          'PRJ-PLAN-REQUIRED',
          '--name',
          'Bounded project',
          '--summary',
          'Schedule',
          '--tier',
          'public',
        ],
        () => undefined
      )
    ).rejects.toThrow('--plan');
  });

  it('reports a missing plan or a malformed project id as invalid input with the expected shape', async () => {
    const base = [
      'create',
      '--name',
      'Bounded project',
      '--summary',
      'Schedule',
      '--tier',
      'public',
    ];
    await expect(
      main([...base, '--project-id', 'PRJ-PLAN-REQUIRED'], () => undefined)
    ).rejects.toMatchObject({
      message: expect.stringContaining('"start_date"'),
      details: { code: 'INVALID_INPUT', category: 'invalid_input' },
    });
    await expect(
      main([...base, '--project-id', 'prj-lower', '--plan', '{}'], () => undefined)
    ).rejects.toMatchObject({
      message: expect.stringContaining('PRJ-<UPPER_SNAKE_OR_DASH_ID>'),
      details: { category: 'invalid_input' },
    });
  });

  it('rejects an incomplete bounded plan in the project creation preview', async () => {
    await expect(
      main(
        [
          'create',
          '--project-id',
          'PRJ-PLAN-PREVIEW',
          '--name',
          'Bounded project',
          '--summary',
          'Schedule preview',
          '--tier',
          'public',
          '--plan',
          '{"start_date":"2026-12-01"}',
          '--dry-run',
        ],
        () => undefined
      )
    ).rejects.toThrow('Invalid bounded project plan');
  });

  it('previews the exact initial Deliverable from the Project create command', async () => {
    const commitment = {
      deliverable_id: 'DEL-OUT',
      accepting_actor_id: 'user:owner',
      outcome: {
        outcome_id: 'OUT-PREVIEW',
        requested_result: 'Publish report',
        deliverable_kind: 'report',
        success_criteria: ['Report is complete'],
        evidence_required: true,
        expected_artifacts: [],
        verification_method: 'human_acceptance',
      },
    };
    const args = [
      'create',
      '--project-id',
      'PRJ-DELIVERABLE-PREVIEW',
      '--name',
      'Bounded project',
      '--summary',
      'Review output',
      '--tier',
      'public',
      '--plan',
      JSON.stringify({
        start_date: '2026-11-01',
        end_date: '2026-12-01',
        milestones: [],
        budget: { currency: 'USD', amount_minor: 100 },
        resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
      }),
      '--dry-run',
      '--json',
    ];
    const output: unknown[] = [];
    await main([...args, '--deliverables', JSON.stringify([commitment])], (value) =>
      output.push(value)
    );
    expect(JSON.parse(String(output[0]))).toMatchObject({ deliverables: [commitment] });
    await expect(
      main([...args, '--deliverables', JSON.stringify([commitment, commitment])])
    ).rejects.toThrow('Duplicate project deliverable ID');
  });

  it('requires approved Mission Brief scope for a mission-linked submission', async () => {
    await expect(
      main(
        [
          'submit-deliverable',
          'PRJ-NONEXISTENT',
          '--deliverable-id',
          'DEL-OUT',
          '--artifacts',
          'ART-OUT',
          '--mission-id',
          'MSN-NONEXISTENT',
        ],
        () => undefined
      )
    ).rejects.toThrow('The approved Mission Brief must include this project deliverable.');
  });

  it('accepts metadata objects and rejects unsafe or non-object JSON', () => {
    expect(parseProjectMetadata('{"owner":"ops"}')).toEqual({ owner: 'ops' });
    expect(() => parseProjectMetadata('[]')).toThrow('--metadata must be a JSON object');
    expect(() => parseProjectMetadata('{"__proto__":{"polluted":true}}')).toThrow(
      '--metadata contains a dangerous JSON key'
    );
  });

  it('routes project CLI output through the harness printer', async () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/project_controller.ts'), {
        encoding: 'utf8',
      })
    );
    expect(source).not.toContain('console.log');
    expect(source).not.toContain('console.error');
    expect(source).toContain('run: ({ argv, print }) => main(argv, print)');

    const output: unknown[] = [];
    await main(['help'], (value) => output.push(value));
    expect(output).toHaveLength(1);
    expect(String(output[0])).toContain('Project controller');
  });
});
