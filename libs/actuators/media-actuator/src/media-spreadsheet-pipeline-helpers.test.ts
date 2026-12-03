import { describe, expect, it } from 'vitest';
import { normalizeXlsxDesignProtocol } from './media-spreadsheet-pipeline-helpers.js';

describe('normalizeXlsxDesignProtocol', () => {
  it('keeps sheet fields it does not coerce (comments, hyperlinks, raw sheet XML)', () => {
    const normalized = normalizeXlsxDesignProtocol({
      sheets: [
        {
          id: 'sheet1',
          name: 'Entry',
          rows: [],
          comments: [{ ref: 'C6', author: 'reviewer', text: 'Choose 「あり」' }],
          hyperlinks: [{ ref: 'A1', target: 'https://example.com' }],
          legacyDrawingRId: 'rId2',
          sheetFormatPrXml: '<sheetFormatPr defaultRowHeight="15" customHeight="1"/>',
          phoneticPrXml: '<phoneticPr fontId="13"/>',
          extensions: '<extLst></extLst>',
        },
      ],
    });
    const sheet = normalized.sheets[0];
    expect(sheet.comments).toEqual([{ ref: 'C6', author: 'reviewer', text: 'Choose 「あり」' }]);
    expect(sheet.hyperlinks?.[0]?.target).toBe('https://example.com');
    expect(sheet.legacyDrawingRId).toBe('rId2');
    expect(sheet.sheetFormatPrXml).toContain('customHeight="1"');
    expect(sheet.phoneticPrXml).toBe('<phoneticPr fontId="13"/>');
    expect(sheet.extensions).toBe('<extLst></extLst>');
    expect(sheet.mergeCells).toEqual([]);
  });
});
