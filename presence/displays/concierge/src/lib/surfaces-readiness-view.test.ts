import { describe, expect, it } from 'vitest';
import { projectSurfacesReadinessView } from './surfaces-readiness-view';

describe('surfaces-readiness-view (MSG-04)', () => {
  it('projects a multi-surface doctor report into Concierge rows', () => {
    const view = projectSurfacesReadinessView({
      status: 'warn',
      checks: [],
      next_steps: ['Configure Slack allowlist'],
      surfaces: {
        slack: {
          status: 'warn',
          checks: [
            { id: 'binding', severity: 'ok', summary: 'tokens present' },
            {
              id: 'allowlist',
              severity: 'warn',
              summary: 'allowlist uses default',
              next: 'Configure Slack allowlist',
            },
          ],
          next_steps: ['Configure Slack allowlist'],
        },
        imessage: {
          status: 'ok',
          checks: [{ id: 'binding', severity: 'ok', summary: 'imsg ready' }],
          next_steps: [],
        },
      },
    });
    expect(view.status).toBe('warn');
    expect(view.next_steps).toEqual(['Configure Slack allowlist']);
    expect(view.rows).toHaveLength(2);
    expect(view.rows.find((r) => r.surface === 'slack')).toMatchObject({
      status: 'warn',
      next: 'Configure Slack allowlist',
    });
    expect(view.rows.find((r) => r.surface === 'imessage')?.status).toBe('ok');
  });
});
