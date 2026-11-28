import * as path from 'node:path';
import type { ValidateFunction } from 'ajv';
import { compileSchema, defineCatalog } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeReaddir,
} from '@agent/core/secure-io';
import { parseSafeJsonObjectValue, readSafeJsonValueFile } from './json-input.js';

export type TaskTrigger =
  | { type: 'schedule'; cron: string; timezone?: string }
  | { type: 'event'; event_name: string; source?: string; conditions?: string[] }
  | { type: 'manual'; prompt: string };

export type TaskScenario = {
  id: string;
  title: string;
  description: string;
  trigger: TaskTrigger;
  input: { sources: string[]; required_params: string[]; optional_params?: string[] };
  first_run: { reasoning_required: boolean; questions: string[]; profile_output: string };
  repeat_run: {
    pipeline_template: string;
    params_from_profile: boolean;
    profile_input?: string;
    reviewed_pipeline_sha256?: string;
    output_bindings?: Record<string, string>;
    output_directory_context_key?: string;
    profile_literals?: Record<string, string>;
    personal_artifact_inputs?: string[];
    require_selected_tenant?: boolean;
  };
  result: {
    artifacts: string[];
    summary_format: 'markdown' | 'json' | 'text';
    json_required_fields?: Record<string, string[]>;
    aws_pricing?: { workload: string; output: string };
    html_report?: { source: string; output: string; title: string; subtitle: string };
  };
  approval_boundary: {
    required_for: string[];
    default_action: 'draft-only' | 'notify-only' | 'requires-human-approval';
  };
};

const TASK_SCENARIO_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/task-scenario.schema.json'
);
function taskScenarioCatalog(filePath: string) {
  return defineCatalog<TaskScenario>({
    id: 'task-scenario',
    path: filePath,
    schema: TASK_SCENARIO_SCHEMA_PATH,
  });
}

let validateTaskScenarioSchema: ValidateFunction | null = null;

function validator(): ValidateFunction {
  validateTaskScenarioSchema ||= compileSchema(TASK_SCENARIO_SCHEMA_PATH);
  return validateTaskScenarioSchema;
}

export function validateTaskScenario(value: unknown): TaskScenario {
  const validate = validator();
  if (!validate(value)) {
    const details = (validate.errors ?? [])
      .map((error) => `${error.instancePath || '/'} ${error.message || 'invalid value'}`)
      .join('; ');
    throw new Error(`Invalid TaskScenario${details ? `: ${details}` : ''}`);
  }
  return value as TaskScenario;
}

export function loadTaskScenario(filePath: string): TaskScenario {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: true });
  if (!safeExistsSync(safeFilePath) || !safeLstat(safeFilePath).isFile()) {
    throw new Error(`TaskScenario must be a regular file: ${filePath}`);
  }
  return taskScenarioCatalog(safeFilePath).load();
}

export function parseTaskRecord(value: unknown, label: string): Record<string, unknown> {
  return parseSafeJsonObjectValue(value, label);
}

export function loadTaskRecord(filePath: string, label: string): Record<string, unknown> {
  const safeFilePath = assertSafeRepositoryPath(filePath, { allowMissingLeaf: false });
  if (!safeExistsSync(safeFilePath) || !safeLstat(safeFilePath).isFile()) {
    throw new Error(`${label} must be an existing regular file: ${filePath}`);
  }
  return parseTaskRecord(readSafeJsonValueFile<unknown>(safeFilePath, label), label);
}

export const PRODUCT_TASK_SCENARIO_DIR = pathResolver.knowledge('product/task-scenarios');

export function listTaskScenarioFiles(scenarioDir = PRODUCT_TASK_SCENARIO_DIR): string[] {
  const safeScenarioDir = assertSafeRepositoryPath(scenarioDir, { allowMissingLeaf: true });
  if (!safeExistsSync(safeScenarioDir) || !safeLstat(safeScenarioDir).isDirectory()) {
    return [];
  }

  return safeReaddir(safeScenarioDir)
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => assertSafeRepositoryPath(path.join(safeScenarioDir, entry)))
    .filter((filePath) => safeLstat(filePath).isFile())
    .sort((left, right) => left.localeCompare(right));
}
