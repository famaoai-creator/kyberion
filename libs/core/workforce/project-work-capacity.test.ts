import { afterEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ load: vi.fn() }));

vi.mock('../project/project-registry.js', () => ({ loadProjectRecord: project.load }));
vi.mock('./work-item-lease.js', () => ({ isWorkLeaseLive: () => true }));

import { assertProjectWorkCapacity } from './project-work-capacity.js';
import type { WorkItem, WorkLease } from './work-coordination-types.js';

const scope = { project_id: 'PRJ-CAP', tenant_slug: 'acme', organization_id: 'ORG-1' };

function item(itemId: string): WorkItem {
  return {
    item_id: itemId,
    project_id: scope.project_id,
    context: { ...scope, work_shape: 'solution_project' },
  } as unknown as WorkItem;
}

function activeProject(maxParallel: number) {
  const today = new Date().toISOString().slice(0, 10);
  return {
    ...scope,
    status: 'active',
    plan: {
      start_date: today,
      end_date: today,
      resources: { member_ids: [], nhi_ids: [], max_parallel: maxParallel },
    },
  };
}

describe('assertProjectWorkCapacity', () => {
  afterEach(() => project.load.mockReset());

  it('refuses new execution at the parallel limit but lets in-flight work complete', () => {
    project.load.mockReturnValue(activeProject(1));
    const finishing = item('finishing');
    const other = item('other');
    const leases = () => [{ item_id: other.item_id } as unknown as WorkLease];

    expect(() => assertProjectWorkCapacity(finishing, () => [finishing, other], leases)).toThrow(
      /concurrent work limit/
    );
    expect(() =>
      assertProjectWorkCapacity(finishing, () => [finishing, other], leases, undefined, 'complete')
    ).not.toThrow();
  });

  it('still refuses completion outside the approved schedule', () => {
    project.load.mockReturnValue({ ...activeProject(1), status: 'paused' });
    const finishing = item('finishing');
    expect(() =>
      assertProjectWorkCapacity(
        finishing,
        () => [finishing],
        () => [],
        undefined,
        'complete'
      )
    ).toThrow(/approved schedule/);
  });
});
