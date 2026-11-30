import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProjectDependencyWaits } from './ProjectDependencyWaits';

const mt = (key: string, fallback: string) =>
  key === 'chronos_dependency_acceptance_missing' ? 'Acceptance receipt missing' : fallback;

describe('Project dependency waits', () => {
  it('renders the actionable reason, both titles and the WorkItem IDs', () => {
    const html = renderToStaticMarkup(
      createElement(ProjectDependencyWaits, {
        mt,
        waits: [
          {
            item_id: 'work-ship',
            title: 'Ship the release',
            predecessor_item_id: 'work-verify',
            predecessor_title: 'Verify the release',
            reason: 'acceptance_missing',
          },
        ],
      })
    );
    expect(html).toContain('<summary>Waiting on dependencies');
    expect(html).toContain('Acceptance receipt missing');
    expect(html).toContain('Check the preceding submission and its acceptance evidence.');
    expect(html).toContain('Ship the release');
    expect(html).toContain('Verify the release');
    expect(html).toContain('<code>work-verify</code>');
    expect(html).toContain('<code>work-ship</code>');
  });

  it('shows the declared predecessor ID when there is no visible predecessor title', () => {
    const html = renderToStaticMarkup(
      createElement(ProjectDependencyWaits, {
        mt: (key, fallback) =>
          key === 'chronos_dependency_predecessor_unavailable'
            ? 'このプロジェクトで前段の作業を確認できません'
            : fallback,
        waits: [{
          item_id: 'work-ship',
          predecessor_item_id: 'work-unavailable',
          reason: 'predecessor_unavailable',
        }],
      })
    );
    expect(html).toContain('このプロジェクトで前段の作業を確認できません');
    expect(html).toContain('<code>work-unavailable</code>');
  });

  it('guides the operator to check for a reverted change when convergence evidence is missing', () => {
    const html = renderToStaticMarkup(createElement(ProjectDependencyWaits, {
      mt,
      waits: [{
        item_id: 'work-ship',
        predecessor_item_id: 'work-merge',
        reason: 'convergence_missing',
      }],
    }));
    expect(html).toContain('Check whether the change is on main or was reverted.');
  });

  it('shows a verified revert as the specific reason for waiting', () => {
    const html = renderToStaticMarkup(createElement(ProjectDependencyWaits, {
      mt,
      waits: [{
        item_id: 'work-ship',
        predecessor_item_id: 'work-merge',
        reason: 'convergence_reverted',
      }],
    }));
    expect(html).toContain('The preceding change was reverted on main');
    expect(html).toContain('Review the revert before resuming the dependent work.');
  });

  it('omits the disclosure when there are no waits', () => {
    expect(renderToStaticMarkup(createElement(ProjectDependencyWaits, { mt, waits: [] }))).toBe('');
  });
});
