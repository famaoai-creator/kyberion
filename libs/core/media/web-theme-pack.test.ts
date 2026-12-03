import path from 'node:path';
import { createAjv } from '../foundation/ajv.js';
import { compileSchemaFromPath } from '@agent/core/schema-loader';
import { safeReadFile } from '@agent/core/secure-io';
import { describe, expect, it } from 'vitest';

/** The parts of a pipeline template these tests read. */
interface TemplateStep {
  id?: string;
  op?: string;
  produces?: { channel?: string };
  params?: {
    fragment?: string;
    instruction?: string;
    theme_from?: string;
    web_theme_from?: string;
    web_from?: string;
    context?: Record<string, string> | string[];
    then?: TemplateStep[];
  };
}

function readTemplate(relativePath: string): { steps?: TemplateStep[] } {
  return JSON.parse(
    safeReadFile(path.resolve(process.cwd(), relativePath), { encoding: 'utf8' }) as string
  );
}

describe('web theme pack schema', () => {
  it('validates the example web theme pack', () => {
    const root = process.cwd();
    // Ajv defaults (createAjv's strict / union-type overrides undone); formats registered.
    const ajv = createAjv({ allErrors: true, strict: undefined, allowUnionTypes: undefined });
    const validate = compileSchemaFromPath(
      ajv,
      path.resolve(root, 'knowledge/product/schemas/web-theme-pack.schema.json')
    );
    const example = JSON.parse(
      safeReadFile(path.resolve(root, 'knowledge/product/schemas/web-theme-pack.example.json'), {
        encoding: 'utf8',
      }) as string
    );

    expect(validate(example)).toBe(true);
  });

  it('threads the web design theme into the web concept pipeline', () => {
    const pipeline = readTemplate('knowledge/product/pipeline-templates/build-web-concept.json');
    const renderPreview = pipeline.steps?.find((step) => step.id === 'render_preview');
    const includeParams = renderPreview?.params || {};
    const context = Array.isArray(includeParams.context) ? {} : (includeParams.context ?? {});

    expect(renderPreview?.op).toBe('core:include');
    expect(includeParams?.fragment).toBe('fragments/html-web-preview.json');
    expect(context.html_brief).toBe('{{concept_brief}}');
    expect(context.design_system_brief).toBe('{{design_theme}}');
    expect(context.output_path).toBe('{{output_path}}');
    expect(String(context.preview_label || '')).toBe('{{preview_label}}');
  });

  it('routes web imports through the web theme pack branch', () => {
    const extractTheme = readTemplate(
      'knowledge/product/pipeline-templates/extract-brand-theme.json'
    );
    const importHtml = readTemplate(
      'knowledge/product/pipeline-templates/import-brand-from-html.json'
    );

    const webExtractSteps = extractTheme.steps?.[0]?.params?.then || [];
    const webExtractStep = webExtractSteps.find((step) => step.id === 'synthesize_theme_web');
    const webExtractSaveStep = webExtractSteps.find((step) => step.id === 'save_brand_web');
    const webImportStep = importHtml.steps?.find((step) => step.id === 'synthesize_theme');
    const webImportSaveStep = importHtml.steps?.find((step) => step.id === 'save_brand');

    expect(webExtractStep?.produces?.channel).toBe('active_web_theme');
    expect(webExtractStep?.params?.instruction).toContain('Web サイト');
    expect(webExtractSaveStep?.params?.web_theme_from).toBe('active_web_theme');
    expect(webExtractSaveStep?.params?.web_from).toBe('web_snapshot');
    expect(webImportStep?.produces?.channel).toBe('active_web_theme');
    expect(webImportStep?.params?.context).toEqual(['{{web_snapshot}}']);
    expect(webImportSaveStep?.params?.theme_from).toBe('active_web_theme');
    expect(webImportSaveStep?.params?.web_theme_from).toBe('active_web_theme');
    expect(webImportSaveStep?.params?.web_from).toBe('web_snapshot');
  });
});
