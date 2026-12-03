import { describe, expect, it } from 'vitest';
import {
  optionalText,
  optionalTextList,
  parseMediaOpParams,
  parseOcrParam,
} from './media-op-params.js';
import { opCapture } from './media-action-capture.js';
import { opTransform } from './media-action-transform.js';
import { toSemanticComponentRule } from './media-report-shared.js';

const identity = (value: unknown) => value;

describe('parseMediaOpParams', () => {
  it('reads absent params as {} and rejects non-object params', () => {
    expect(parseMediaOpParams('op', undefined)).toEqual({});
    expect(parseMediaOpParams('op', null)).toEqual({});
    expect(() => parseMediaOpParams('op', 'path.pdf')).toThrow(/op: params/);
    expect(() => parseMediaOpParams('op', ['a'])).toThrow(/op: params/);
  });

  it('keeps context keys as strings, numbers as their decimal key, and drops falsy keys', () => {
    expect(
      parseMediaOpParams('op', {
        export_as: 'out',
        from: 7,
        slides_from: '',
        brief_from: false,
        design_from: null,
      })
    ).toEqual({ export_as: 'out', from: '7' });
  });

  it('rejects a context key that would become "[object Object]"', () => {
    expect(() => parseMediaOpParams('op', { export_as: { key: 'x' } })).toThrow(/export_as/);
    expect(() => parseMediaOpParams('op', { owner_labels_from: ['x'] })).toThrow(
      /owner_labels_from/
    );
  });

  it('passes every other field through untouched', () => {
    const options = { compress: true };
    const params = parseMediaOpParams('op', { path: '{{p}}', options, ocr: true });
    expect(params).toEqual({ path: '{{p}}', options, ocr: true });
    expect(params.options).toBe(options);
  });

  it('accepts a positive timeout, ignores 0/null, rejects non-numbers and negatives', () => {
    expect(parseMediaOpParams('op', { timeout_ms: 5000 }).timeout_ms).toBe(5000);
    expect(parseMediaOpParams('op', { timeout_ms: 0 })).toEqual({});
    expect(parseMediaOpParams('op', { timeout_ms: null })).toEqual({});
    expect(() => parseMediaOpParams('op', { timeout_ms: '5000' })).toThrow(/timeout_ms/);
    expect(() => parseMediaOpParams('op', { timeout_ms: -1 })).toThrow(/timeout_ms/);
  });
});

describe('parseOcrParam', () => {
  it('is null unless OCR is enabled, without checking disabled options', () => {
    expect(parseOcrParam('op', undefined)).toBeNull();
    expect(parseOcrParam('op', false)).toBeNull();
    expect(parseOcrParam('op', { enabled: false, mode: 'not-a-mode' })).toBeNull();
    expect(parseOcrParam('op', true)).toEqual({});
  });

  it('keeps valid options and ignores empty ones', () => {
    expect(
      parseOcrParam('op', {
        enabled: true,
        language: 'jpn',
        mode: 'local_only',
        min_area_ratio: 0.1,
      })
    ).toEqual({ language: 'jpn', mode: 'local_only', min_area_ratio: 0.1 });
    expect(parseOcrParam('op', { enabled: true, language: '', mode: null })).toEqual({});
  });

  it('rejects a mistyped mode instead of routing it as the most permissive mode', () => {
    expect(() => parseOcrParam('op', { enabled: true, mode: 'local-only' })).toThrow(
      /ocr\.mode 'local-only'/
    );
  });

  it('rejects wrongly typed language and min_area_ratio', () => {
    expect(() => parseOcrParam('op', { enabled: true, language: 5 })).toThrow(/ocr\.language/);
    expect(() => parseOcrParam('op', { enabled: true, min_area_ratio: '0.1' })).toThrow(
      /ocr\.min_area_ratio/
    );
  });
});

describe('optionalText / optionalTextList', () => {
  it('reads strings and numbers, rejects other values', () => {
    expect(optionalText('op', 'sheet', undefined)).toBeUndefined();
    expect(optionalText('op', 'sheet', 'Data')).toBe('Data');
    expect(optionalText('op', 'sheet', 2)).toBe('2');
    expect(() => optionalText('op', 'sheet', { name: 'Data' })).toThrow(/op: sheet/);
  });

  it('reads a single pattern or a list of patterns', () => {
    expect(optionalTextList('op', 'parts', 'ppt/slides/*')).toBe('ppt/slides/*');
    expect(optionalTextList('op', 'parts', ['a', 1])).toEqual(['a', '1']);
    expect(() => optionalTextList('op', 'parts', ['a', null])).toThrow(/parts\[1\]/);
  });
});

describe('typed op entry points', () => {
  it('pdf_extract rejects a mistyped OCR mode before reading the file', async () => {
    await expect(
      opCapture(
        'pdf_extract',
        { path: 'does-not-exist.pdf', ocr: { enabled: true, mode: 'local-only' } },
        {},
        identity
      )
    ).rejects.toThrow(/pdf_extract: ocr\.mode 'local-only'/);
  });

  it('transform ops reject an object context key instead of reading ctx["[object Object]"]', async () => {
    await expect(
      opTransform('set', { key: { nested: true }, value: 1 }, {}, identity)
    ).rejects.toThrow(/set: key/);
    await expect(opTransform('set', { key: 'k', value: 1 }, {}, identity)).resolves.toEqual({
      k: 1,
    });
  });
});

describe('toSemanticComponentRule', () => {
  it('keeps rule fields of the declared type and drops the rest', () => {
    expect(
      toSemanticComponentRule({
        spacing_before: 120,
        bold: true,
        color_role: 'accent',
        font_size: '20',
        unrelated: 'x',
      })
    ).toEqual({ spacing_before: 120, bold: true, color_role: 'accent' });
  });
});
