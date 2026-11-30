import { workItemScheduleCreation } from '../workforce/work-item-schedule.js';
import { pathToFileURL } from 'node:url';
import type { ValidateFunction } from 'ajv';
import { compileSchema, createAjv } from '../foundation/ajv.js';
import { pathResolver } from '../path-resolver.js';

/** A bounded plan. Legacy Project records can be read before their plan is agreed. */
export interface ProjectPlan {
  start_date: string;
  end_date: string;
  milestones: Array<{ milestone_id: string; title: string; due_date: string }>;
  budget: { currency: string; amount_minor: number };
  resources: { member_ids: string[]; nhi_ids: string[]; max_parallel: number };
}

let validatePlan: ValidateFunction<ProjectPlan> | undefined;

/** Use the stored Project contract for early admission of an authored plan. */
export function parseProjectPlanContract(value: unknown): ProjectPlan {
  if (!validatePlan) {
    const schema = pathResolver.knowledge('product/schemas/project-record.schema.json');
    const ajv = createAjv();
    compileSchema(schema, ajv);
    validatePlan = ajv.getSchema<ProjectPlan>(pathToFileURL(schema).href + '#/properties/plan');
  }
  if (!validatePlan?.(value)) throw new Error('A valid bounded Project plan is required.');
  assertProjectPlanDates(value);
  return value;
}

export function assertProjectPlanDates(plan: ProjectPlan): void {
  workItemScheduleCreation({ startDate: plan.start_date, dueDate: plan.end_date });
  const ids = new Set<string>();
  for (const milestone of plan.milestones) {
    if (ids.has(milestone.milestone_id)) throw new Error('Duplicate project milestone ID.');
    ids.add(milestone.milestone_id);
    workItemScheduleCreation({ dueDate: milestone.due_date });
    if (milestone.due_date < plan.start_date || milestone.due_date > plan.end_date) {
      throw new Error(`Milestone ${milestone.milestone_id} must fall within the project schedule.`);
    }
  }
}

/** The Project dates are inclusive UTC calendar dates. */
export function isWithinProjectSchedule(plan: ProjectPlan, now: Date): boolean {
  const day = now.toISOString().slice(0, 10);
  return plan.start_date <= day && day <= plan.end_date;
}
