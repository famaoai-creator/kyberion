import { describe, expect, it } from 'vitest';
import { projectSurfacesReadinessView } from '../../../lib/surfaces-readiness-view';

describe('SurfacesReadinessPane (MSG-04 UI wiring)', () => {
  it('keeps doctor next_steps on the projected view the pane renders', () => {
    const view = projectSurfacesReadinessView({
      status: 'warn',
      checks: [],
      next_steps: ['pnpm surfaces doctor --surface slack'],
      surfaces: {
        slack: {
          status: 'warn',
          checks: [
            {
              id: 'allowlist',
              severity: 'warn',
              summary: 'Slack allowlist is empty',
              next: 'pnpm surfaces allowlist add slack …',
            },
          ],
          next_steps: ['pnpm surfaces allowlist add slack …'],
        },
      },
    });
    expect(view.rows).toEqual([
      expect.objectContaining({
        surface: 'slack',
        status: 'warn',
        next: 'pnpm surfaces allowlist add slack …',
      }),
    ]);
    expect(view.next_steps).toEqual(['pnpm surfaces doctor --surface slack']);
  });
});
