import { describe, expect, it } from 'vitest';
import Ajv from 'ajv/dist/2020.js';
import * as path from 'node:path';
import { safeReadFile } from '@agent/core/secure-io';
import {
  BROWSER_OPERATOR_BRIEF_FIELDS,
  validateBrowserOperatorBrief,
} from './browser-operator-delegation.js';

/**
 * BR-P0-02 — `browser-operator-brief.schema.json` (what planners read) and
 * `validateBrowserOperatorBrief` (what `submit` / `brief validate` enforce)
 * must agree. Checked three ways: same field list, same verdict on a case
 * table, and everything the runtime normalizes is schema-valid.
 */
function loadJson(relative: string): Record<string, unknown> {
  return JSON.parse(
    safeReadFile(path.join(process.cwd(), relative), { encoding: 'utf8' }) as string
  );
}

const schema = loadJson('knowledge/product/schemas/browser-operator-brief.schema.json');
const validateSchema = new Ajv({ allErrors: true, strict: false }).compile(schema);

const BASE = {
  version: 1,
  goal: 'Report the page title',
  constraints: ['Stay on example.com'],
  stop_conditions: ['Title captured'],
  allowed_origins: ['https://example.com'],
  report_fields: ['title'],
};

function runtimeAccepts(brief: unknown): boolean {
  try {
    validateBrowserOperatorBrief(brief);
    return true;
  } catch {
    return false;
  }
}

describe('browser-operator brief: schema ↔ runtime parity (BR-P0-02)', () => {
  it('lists exactly the fields the runtime validator knows', () => {
    expect(Object.keys(schema.properties as Record<string, unknown>).sort()).toEqual(
      [...BROWSER_OPERATOR_BRIEF_FIELDS].sort()
    );
    expect(schema.additionalProperties).toBe(false);
    expect((schema.required as string[]).every((key) => key in (schema.properties as object))).toBe(
      true
    );
  });

  const valid: Record<string, unknown> = {
    minimal: BASE,
    'with ceiling and notes': { ...BASE, risk_ceiling: 'low', notes: 'n' },
    'with budget': { ...BASE, max_steps: 5, timeout_sec: 90.5 },
    'budget at the limits': { ...BASE, max_steps: 100, timeout_sec: 3600 },
    'http origin with a path': { ...BASE, allowed_origins: ['http://localhost:3000/app'] },
    'shipped example': loadJson(
      'knowledge/product/orchestration/browser-operator-brief.example.json'
    ),
  };

  const invalid: Record<string, unknown> = {
    'wrong version': { ...BASE, version: 2 },
    'missing goal': { ...BASE, goal: undefined },
    'blank goal': { ...BASE, goal: '   ' },
    'no stop conditions': { ...BASE, stop_conditions: [] },
    'blank stop condition': { ...BASE, stop_conditions: [' '] },
    'no origins': { ...BASE, allowed_origins: [] },
    'non-url origin': { ...BASE, allowed_origins: ['example.com'] },
    'non-http origin': { ...BASE, allowed_origins: ['ftp://example.com'] },
    'bad ceiling': { ...BASE, risk_ceiling: 'high' },
    'unknown field': { ...BASE, extra: true },
    'zero max_steps': { ...BASE, max_steps: 0 },
    'fractional max_steps': { ...BASE, max_steps: 2.5 },
    'oversized max_steps': { ...BASE, max_steps: 101 },
    'string max_steps': { ...BASE, max_steps: '3' },
    'zero timeout': { ...BASE, timeout_sec: 0 },
    'oversized timeout': { ...BASE, timeout_sec: 3601 },
    'string timeout': { ...BASE, timeout_sec: '30' },
    'non-string notes': { ...BASE, notes: 5 },
    'secret-named key': { ...BASE, password: 'x' },
  };

  it.each(Object.entries(valid))('both accept: %s', (_name, brief) => {
    expect(validateSchema(brief), JSON.stringify(validateSchema.errors)).toBe(true);
    expect(runtimeAccepts(brief)).toBe(true);
  });

  it.each(Object.entries(invalid))('both reject: %s', (_name, brief) => {
    expect(validateSchema(brief)).toBe(false);
    expect(runtimeAccepts(brief)).toBe(false);
  });

  it('everything the runtime normalizes is schema-valid', () => {
    for (const brief of Object.values(valid)) {
      const normalized = validateBrowserOperatorBrief(brief);
      expect(validateSchema(normalized), JSON.stringify(validateSchema.errors)).toBe(true);
    }
  });
});
