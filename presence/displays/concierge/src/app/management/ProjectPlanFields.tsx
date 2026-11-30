import * as React from 'react';
import type { ConciergeMessageKey } from '../../lib/i18n';
import type { blankProjectPlan } from './management-client';

export function ProjectPlanFields({
  value,
  onChange,
  disabled,
  t,
}: {
  value: typeof blankProjectPlan;
  onChange: (value: typeof blankProjectPlan) => void;
  disabled?: boolean;
  t: (key: ConciergeMessageKey) => string;
}) {
  return (
    <fieldset disabled={disabled}>
      <legend>{t('management.project_plan')}</legend>
      {(
        [
          ['start', 'management.plan_start', 'date'],
          ['end', 'management.plan_end', 'date'],
          ['currency', 'management.plan_currency', 'text'],
          ['budget', 'management.plan_budget', 'number'],
          ['parallel', 'management.plan_parallel', 'number'],
          ['members', 'management.plan_members', 'text'],
          ['agents', 'management.plan_agents', 'text'],
        ] as const
      ).map(([key, label, type]) => (
        <label key={key}>
          {t(label)}
          <input
            type={type}
            required={key !== 'members' && key !== 'agents'}
            min={key === 'parallel' ? 1 : key === 'budget' ? 0 : undefined}
            step={type === 'number' ? 1 : undefined}
            maxLength={key === 'currency' ? 3 : undefined}
            value={value[key]}
            onChange={(event) => onChange({ ...value, [key]: event.target.value })}
          />
        </label>
      ))}
    </fieldset>
  );
}
