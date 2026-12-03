import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { createAjv } from '../foundation/ajv.js';
import { compileSchemaFromPath } from '../schema-loader.js';
import { safeReadFile } from '../secure-io.js';

describe('pptx theme pack schema', () => {
  it('accepts the bundled example contract', () => {
    // Same options as before; createAjv registers the format vocabulary.
    const ajv = createAjv({ allErrors: true, strict: false, allowUnionTypes: true });
    const validate = compileSchemaFromPath(
      ajv,
      path.resolve(process.cwd(), 'knowledge/product/schemas/pptx-theme-pack.schema.json')
    );
    const example = JSON.parse(
      safeReadFile(
        path.resolve(process.cwd(), 'knowledge/product/schemas/pptx-theme-pack.example.json'),
        { encoding: 'utf8' }
      ) as string
    );
    expect(validate(example)).toBe(true);
  });
});
