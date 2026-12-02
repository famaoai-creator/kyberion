import { describe, expect, it } from 'vitest';
import type { PdfDesignProtocol, PdfLayoutElement } from '@agent/core/contracts/pdf-protocol';
import { buildPdfPageOcrOverlayLines, mapOcrLineToPdfOverlay } from './media-pdf-helpers.js';
import { buildXlsxProtocolFromPdfDesign, pdfTextHexColor } from './media-pdf-protocol-helpers.js';

const page = { pageNumber: 2, width: 600, height: 800 };

function text(overrides: Partial<PdfLayoutElement>): PdfLayoutElement {
  return { type: 'text', x: 40, y: 60, width: 80, height: 12, text: 'Row', ...overrides };
}

function designWith(elements: PdfLayoutElement[]): PdfDesignProtocol {
  return {
    version: '1.0.0',
    generatedAt: '2026-01-01T00:00:00.000Z',
    source: { format: 'markdown', body: '' },
    content: { text: '', pages: [{ pageNumber: 1, width: 600, height: 800, text: '', elements }] },
  };
}

describe('mapOcrLineToPdfOverlay reads untyped OCR lines field by field', () => {
  it('maps a well-formed line into page space', () => {
    const line = mapOcrLineToPdfOverlay(
      page,
      { text: '  Quarterly   report ', confidence: 80, bbox: { x0: 10, y0: 20, x1: 110, y1: 40 } },
      0,
      0
    );
    expect(line).toEqual({
      id: 'pdf-ocr-2-1',
      type: 'heading',
      x: 10,
      y: 20,
      width: 100,
      height: 20,
      text: 'Quarterly report',
      fontSize: 18,
      confidence: 80,
    });
  });

  it('treats a non-object line or bbox as empty instead of throwing', () => {
    expect(mapOcrLineToPdfOverlay(page, 'not a line', 0, 90)).toBeNull();
    expect(mapOcrLineToPdfOverlay(page, null, 0, 90)).toBeNull();
    const line = mapOcrLineToPdfOverlay(page, { text: 'Body text', bbox: 'oops' }, 3, 90);
    expect(line).toMatchObject({ id: 'pdf-ocr-2-4', x: 0, y: 0, width: 1, height: 1 });
    expect(line?.confidence).toBe(90);
  });

  it('drops low-confidence lines and falls back to the payload text', () => {
    const lines = buildPdfPageOcrOverlayLines(page, undefined, {
      data: { text: 'Title\nSecond line here', confidence: 70, lines: [{ text: 'x' }] },
    });
    expect(lines.map((line) => [line.type, line.text])).toEqual([
      ['heading', 'Title'],
      ['text', 'Second line here'],
    ]);
  });
});

describe('pdfTextHexColor', () => {
  const colorOf = (color: unknown) => pdfTextHexColor({ color });

  it('normalizes the parser RGB tuple to RRGGBB', () => {
    expect(pdfTextHexColor(text({ color: [1, 0, 0] }))).toBe('FF0000');
    expect(pdfTextHexColor(text({ color: [0.2, 0.4, 0.6] }))).toBe('336699');
    expect(pdfTextHexColor(text({}))).toBeUndefined();
  });

  it('skips black and near-black, the default text colour', () => {
    expect(pdfTextHexColor(text({ color: [0, 0, 0] }))).toBeUndefined();
    expect(pdfTextHexColor(text({ color: [0.04, 0.01, 0.02] }))).toBeUndefined();
    expect(colorOf('#000000')).toBeUndefined();
    expect(pdfTextHexColor(text({ color: [0.06, 0, 0] }))).toBe('0F0000');
  });

  it('reads hex strings, grey and CMYK, and rejects anything else', () => {
    expect(colorOf('#ff8800')).toBe('FF8800');
    expect(colorOf('f80')).toBe('FF8800');
    expect(colorOf([0.5])).toBe('808080');
    expect(colorOf([0, 1, 1, 0])).toBe('FF0000');
    expect(colorOf('red')).toBeUndefined();
    expect(colorOf([1, 0])).toBeUndefined();
    expect(colorOf([1, 'x', 0])).toBeUndefined();
    expect(colorOf({ r: 1 })).toBeUndefined();
  });
});

/** Borders of a 2×2 grid: columns at x 0/100/200, rows at y 50/100/150. */
function gridBorders(): PdfLayoutElement[] {
  const rule = (x: number, y: number, width: number, height: number): PdfLayoutElement => ({
    type: 'border',
    x,
    y,
    width,
    height,
  });
  return [
    rule(0, 50, 200, 0.5),
    rule(0, 100, 200, 0.5),
    rule(0, 150, 200, 0.5),
    rule(0, 50, 0.5, 100),
    rule(100, 50, 0.5, 100),
    rule(200, 50, 0.5, 100),
  ];
}

describe('buildXlsxProtocolFromPdfDesign text colour', () => {
  it('converts a gridless page whose text carries an RGB colour tuple', () => {
    // Regression: the one-column fallback passed the tuple to the hex-string
    // style key and threw `fontColor.replace is not a function`.
    const protocol = buildXlsxProtocolFromPdfDesign(
      designWith([text({ text: 'Alpha', color: [0.2, 0.4, 0.6] }), text({ y: 90, text: 'Beta' })])
    );
    const [sheet] = protocol.sheets;
    expect(sheet.rows.map((row) => row.cells[0]?.value)).toEqual(['Alpha', 'Beta']);
    const alphaStyle = protocol.styles.cellXfs[sheet.rows[0].cells[0].styleIndex ?? 0];
    expect(alphaStyle.font?.color?.rgb).toBe('#336699');
  });

  it('applies the colour on the grid path and dedups the style per colour', () => {
    const protocol = buildXlsxProtocolFromPdfDesign(
      designWith([
        ...gridBorders(),
        text({ x: 10, y: 60, text: 'Red A', color: [1, 0, 0] }),
        text({ x: 110, y: 60, text: 'Red B', color: [1, 0, 0] }),
        text({ x: 10, y: 110, text: 'Black', color: [0, 0, 0] }),
        text({ x: 110, y: 110, text: 'Plain' }),
      ])
    );
    const cells = protocol.sheets[0].rows.flatMap((row) => row.cells);
    const byValue = new Map(cells.map((cell) => [cell.value, cell.styleIndex ?? 0]));
    const red = protocol.styles.cellXfs[byValue.get('Red A') ?? -1];
    expect(red.font?.color?.rgb).toBe('#FF0000');
    expect(byValue.get('Red B')).toBe(byValue.get('Red A'));
    // Black and uncoloured text share the default style: black adds no font.
    expect(byValue.get('Black')).toBe(byValue.get('Plain'));
    const coloured = protocol.styles.fonts.filter((font) => font.color?.rgb === '#FF0000');
    expect(coloured).toHaveLength(1);
  });
});
