import { expect, it } from 'vitest';
import { parseSchedulesResponse } from './automation-response';

it('keeps suspended and delivery-failed rows visible with their delivery state', () => {
  const row = {
    id: 'fixture',
    name: 'Fixture',
    pipelinePath: 'pipelines/fixture.json',
    actuator: 'system',
    trigger: { type: 'interval', intervalMs: 60_000 },
    enabled: true,
    dueNow: false,
    operatorExcluded: false,
  };
  const schedules = [
    { ...row, lastStatus: 'suspended' },
    { ...row, lastStatus: 'delivery_failed' },
    { ...row, lastStatus: 'succeeded', deliveryState: 'confirmation_required' },
  ];
  expect(parseSchedulesResponse({ accessRole: 'readonly', schedules })?.schedules).toEqual(
    schedules
  );
  expect(
    parseSchedulesResponse({
      accessRole: 'readonly',
      schedules: [{ ...row, deliveryState: 'invalid' }],
    })
  ).toBeUndefined();
});
