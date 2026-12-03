/**
 * Native XLSX Engine — OOXML Spec Compliance & Round-Trip Tests
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import AdmZip from 'adm-zip';
import { generateNativeXlsx } from '../engine.js';
import { distillXlsxDesign } from '@agent/core/media/xlsx-utils';
import type { XlsxDesignProtocol } from '@agent/core/contracts/xlsx-protocol';

// ─── Helpers ────────────────────────────────────────────────

function extractXlsx(xlsxPath: string): Map<string, string> {
  const zip = new AdmZip(xlsxPath);
  const files = new Map<string, string>();
  for (const entry of zip.getEntries()) {
    if (!entry.isDirectory) {
      files.set(entry.entryName, entry.getData().toString('utf8'));
    }
  }
  return files;
}

function countTag(xml: string, tag: string): number {
  const re = new RegExp(`<${tag}[\\s/>]`, 'g');
  return (xml.match(re) || []).length;
}

// ─── Test Protocol ──────────────────────────────────────────

function createTestProtocol(): XlsxDesignProtocol {
  const fonts = [
    { name: 'Yu Gothic', size: 11, scheme: 'minor' as const },
    { name: 'Yu Gothic', size: 11, bold: true, color: { rgb: '#FFFFFF' } },
    { name: 'Yu Gothic', size: 11, color: { rgb: '#333333' } },
  ];
  const fills = [
    { patternType: 'none' as const },
    { patternType: 'gray125' as const },
    { patternType: 'solid' as const, fgColor: { rgb: '#1E3A5F' } },
    { patternType: 'solid' as const, fgColor: { rgb: '#FFFFFF' } },
    { patternType: 'solid' as const, fgColor: { rgb: '#D1FAE5' } },
  ];
  const borders = [
    {},
    {
      left: { style: 'thin' as const, color: { rgb: '#D1D5DB' } },
      right: { style: 'thin' as const, color: { rgb: '#D1D5DB' } },
      top: { style: 'thin' as const, color: { rgb: '#D1D5DB' } },
      bottom: { style: 'thin' as const, color: { rgb: '#D1D5DB' } },
    },
  ];
  const cellXfs = [
    { font: fonts[0], fill: fills[0], border: borders[0] },
    {
      font: fonts[1],
      fill: fills[2],
      border: borders[1],
      alignment: { horizontal: 'center' as const, vertical: 'center' as const },
    },
    {
      font: fonts[2],
      fill: fills[3],
      border: borders[1],
      alignment: { vertical: 'center' as const, wrapText: true },
    },
  ];

  return {
    version: '1.0.0',
    generatedAt: new Date().toISOString(),
    theme: {
      colors: {
        dk1: '000000',
        lt1: 'FFFFFF',
        dk2: '1F2937',
        lt2: 'E5E7EB',
        accent1: '1E3A5F',
        accent2: '10B981',
        accent3: '3B82F6',
        accent4: 'F59E0B',
        accent5: '8B5CF6',
        accent6: 'EF4444',
        hlink: '2563EB',
        folHlink: '7C3AED',
      },
    },
    styles: {
      fonts,
      fills,
      borders,
      numFmts: [],
      cellXfs,
      dxfs: [
        {
          font: { bold: true, color: { rgb: '#006600' } },
          fill: { patternType: 'solid', fgColor: { rgb: '#D1FAE5' }, bgColor: { rgb: '#D1FAE5' } },
        },
      ],
      namedStyles: [{ name: 'Normal', xfId: 0, builtinId: 0, style: cellXfs[0] }],
    },
    sharedStrings: [],
    definedNames: [],
    sheets: [
      {
        id: 'sheet1',
        name: 'テストシート',
        state: 'visible',
        dimension: 'A1:E5',
        sheetView: {
          tabSelected: true,
          zoomScale: 100,
          frozenRows: 1,
          frozenCols: 1,
        },
        columns: [
          { min: 1, max: 1, width: 10, customWidth: true },
          { min: 2, max: 2, width: 20, customWidth: true },
          { min: 3, max: 3, width: 15, customWidth: true },
          { min: 4, max: 4, width: 12, customWidth: true },
          { min: 5, max: 5, width: 12, customWidth: true },
        ],
        rows: [
          {
            index: 1,
            height: 24,
            customHeight: true,
            cells: [
              { ref: 'A1', type: 's', value: 'No', styleIndex: 1 },
              { ref: 'B1', type: 's', value: '項目名', styleIndex: 1 },
              { ref: 'C1', type: 's', value: '値', styleIndex: 1 },
              { ref: 'D1', type: 's', value: '状態', styleIndex: 1 },
              { ref: 'E1', type: 's', value: '備考', styleIndex: 1 },
            ],
          },
          {
            index: 2,
            cells: [
              { ref: 'A2', type: 'n', value: 1, styleIndex: 2 },
              { ref: 'B2', type: 's', value: 'テスト項目A', styleIndex: 2 },
              { ref: 'C2', type: 'n', value: 100, styleIndex: 2 },
              { ref: 'D2', type: 's', value: '完了', styleIndex: 2 },
              { ref: 'E2', type: 's', value: '', styleIndex: 2 },
            ],
          },
          {
            index: 3,
            cells: [
              { ref: 'A3', type: 'n', value: 2, styleIndex: 2 },
              { ref: 'B3', type: 's', value: 'テスト項目B', styleIndex: 2 },
              { ref: 'C3', type: 'n', value: 200, styleIndex: 2 },
              { ref: 'D3', type: 's', value: '進行中', styleIndex: 2 },
              { ref: 'E3', type: 's', value: 'メモ', styleIndex: 2 },
            ],
          },
        ],
        mergeCells: [{ ref: 'D2:E2' }],
        tables: [],
        conditionalFormats: [
          {
            sqref: 'A2:E3',
            rules: [{ type: 'expression', priority: 1, dxfId: 0, formula: '$D2="完了"' }],
          },
        ],
        dataValidations: [
          {
            sqref: 'D2:D10',
            type: 'list',
            showDropDown: false,
            showErrorMessage: true,
            formula1: '"未着手,進行中,完了"',
          },
        ],
        pageSetup: {
          orientation: 'landscape',
          paperSize: 9,
        },
      },
    ],
  };
}

// ─── Test Suite ─────────────────────────────────────────────

describe('Native XLSX Engine', () => {
  let tmpDir: string;
  let outputPath: string;
  let files: Map<string, string>;

  beforeAll(async () => {
    const tmpRoot = path.join(process.cwd(), 'active/shared/tmp');
    fs.mkdirSync(tmpRoot, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'xlsx-test-'));
    outputPath = path.join(tmpDir, 'test.xlsx');
    await generateNativeXlsx(createTestProtocol(), outputPath);
    files = extractXlsx(outputPath);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ═══════════════════════════════════════════════════════════
  // #1: OOXML Spec Compliance
  // ═══════════════════════════════════════════════════════════

  describe('OOXML Spec Compliance', () => {
    it('should contain all required parts', () => {
      const required = [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/workbook.xml',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/theme/theme1.xml',
        'xl/worksheets/sheet1.xml',
        'xl/sharedStrings.xml',
      ];
      for (const part of required) {
        expect(files.has(part), `Missing: ${part}`).toBe(true);
      }
    });

    it('styles.xml should have correct fill count (min 2: none + gray125)', () => {
      const styles = files.get('xl/styles.xml')!;
      const fillCount = styles.match(/fills count="(\d+)"/);
      expect(fillCount).not.toBeNull();
      expect(parseInt(fillCount![1])).toBeGreaterThanOrEqual(2);
    });

    it('styles.xml should have dxfs with correct count', () => {
      const styles = files.get('xl/styles.xml')!;
      expect(styles).toContain('<dxfs count="1">');
      expect(styles).toContain('<dxf>');
    });

    it('styles.xml should have RGB colors with alpha prefix', () => {
      const styles = files.get('xl/styles.xml')!;
      // All rgb values should be 8 chars (AARRGGBB)
      const rgbValues = [...styles.matchAll(/rgb="([A-Fa-f0-9]+)"/g)].map((m) => m[1]);
      for (const rgb of rgbValues) {
        expect(rgb.length, `RGB ${rgb} should be 8 chars`).toBe(8);
      }
    });

    it('worksheet should have frozen pane with correct topLeftCell', () => {
      const sheet = files.get('xl/worksheets/sheet1.xml')!;
      expect(sheet).toContain('<pane');
      // frozenRows=1, frozenCols=1 → topLeftCell="B2"
      expect(sheet).toContain('topLeftCell="B2"');
    });

    it('worksheet should have pageMargins', () => {
      const sheet = files.get('xl/worksheets/sheet1.xml')!;
      expect(sheet).toContain('<pageMargins');
    });

    it('worksheet should have conditionalFormatting with dxfId', () => {
      const sheet = files.get('xl/worksheets/sheet1.xml')!;
      expect(sheet).toContain('<conditionalFormatting');
      expect(sheet).toContain('dxfId="0"');
    });

    it('worksheet should have dataValidation', () => {
      const sheet = files.get('xl/worksheets/sheet1.xml')!;
      expect(sheet).toContain('<dataValidation');
      expect(sheet).toContain('type="list"');
    });

    it('theme effectStyleLst should have effectStyle wrappers', () => {
      const theme = files.get('xl/theme/theme1.xml')!;
      expect(theme).toContain('<a:effectStyle>');
      const effectStyleLst = theme.match(/<a:effectStyleLst>[\s\S]*?<\/a:effectStyleLst>/);
      expect(effectStyleLst).not.toBeNull();
      if (effectStyleLst) {
        const inner = effectStyleLst[0].replace(/<a:effectStyle>[\s\S]*?<\/a:effectStyle>/g, '');
        expect(inner).not.toContain('<a:effectLst');
      }
    });
  });

  // ═══════════════════════════════════════════════════════════
  // #2: Round-Trip Fidelity
  // ═══════════════════════════════════════════════════════════

  describe('Round-Trip Fidelity', () => {
    let original: XlsxDesignProtocol;
    let roundTripped: XlsxDesignProtocol;

    beforeAll(async () => {
      original = createTestProtocol();
      const gen1 = path.join(tmpDir, 'rt1.xlsx');
      await generateNativeXlsx(original, gen1);

      const extracted = await distillXlsxDesign(gen1);
      const gen2 = path.join(tmpDir, 'rt2.xlsx');
      await generateNativeXlsx(extracted, gen2);

      roundTripped = await distillXlsxDesign(gen2);
    });

    it('should preserve sheet count', () => {
      expect(roundTripped.sheets.length).toBe(original.sheets.length);
    });

    it('should preserve sheet name', () => {
      expect(roundTripped.sheets[0].name).toBe(original.sheets[0].name);
    });

    it('should preserve row count', () => {
      expect(roundTripped.sheets[0].rows.length).toBe(original.sheets[0].rows.length);
    });

    it('should preserve cell values', () => {
      const origRows = original.sheets[0].rows;
      const rtRows = roundTripped.sheets[0].rows;
      for (let ri = 0; ri < origRows.length; ri++) {
        for (let ci = 0; ci < origRows[ri].cells.length; ci++) {
          const origCell = origRows[ri].cells[ci];
          const rtCell = rtRows[ri]?.cells[ci];
          expect(rtCell, `Missing cell at row ${ri} col ${ci}`).toBeDefined();
          if (rtCell) {
            expect(rtCell.ref).toBe(origCell.ref);
            // Compare values (numbers may be strings after extraction)
            if (origCell.value !== '' && origCell.value !== undefined) {
              expect(String(rtCell.value)).toBe(String(origCell.value));
            }
          }
        }
      }
    });

    it('should preserve column count', () => {
      expect(roundTripped.sheets[0].columns.length).toBe(original.sheets[0].columns.length);
    });

    it('should preserve merge cells', () => {
      expect(roundTripped.sheets[0].mergeCells.length).toBe(original.sheets[0].mergeCells.length);
      expect(roundTripped.sheets[0].mergeCells[0].ref).toBe(original.sheets[0].mergeCells[0].ref);
    });

    it('should preserve dimension', () => {
      expect(roundTripped.sheets[0].dimension).toBe(original.sheets[0].dimension);
    });

    it('should preserve frozen pane settings', () => {
      expect(roundTripped.sheets[0].sheetView?.frozenRows).toBe(
        original.sheets[0].sheetView?.frozenRows
      );
      expect(roundTripped.sheets[0].sheetView?.frozenCols).toBe(
        original.sheets[0].sheetView?.frozenCols
      );
    });
  });

  // ═══════════════════════════════════════════════════════════
  // #3: Hyperlinks / comments / phonetic (GridCraft-aligned)
  // ═══════════════════════════════════════════════════════════

  describe('Hyperlinks, comments, and phonetic SST', () => {
    it('round-trips hyperlinks, comments, and rPh', async () => {
      const base = createTestProtocol();
      const protocol: XlsxDesignProtocol = {
        ...base,
        sharedStrings: ['東京都', '大阪'],
        sharedStringsPhonetic: [
          {
            runs: [
              { sb: 0, eb: 2, text: 'トウキョウ' },
              { sb: 2, eb: 3, text: 'ト' },
            ],
            props: { fontId: 1, type: 'noConversion', alignment: 'center' },
          },
          undefined,
        ],
        sheets: [
          {
            id: 'sheet1',
            name: 'LinksComments',
            columns: [],
            rows: [
              {
                index: 1,
                cells: [
                  { ref: 'A1', type: 's', value: '東京都' },
                  { ref: 'B1', type: 's', value: '大阪' },
                ],
              },
            ],
            mergeCells: [],
            tables: [],
            conditionalFormats: [],
            dataValidations: [],
            hyperlinks: [
              {
                ref: 'A1',
                target: 'https://example.com/tokyo',
                tooltip: 'Tokyo',
                external: true,
              },
            ],
            comments: [{ ref: 'B1', author: 'Alice', text: 'Note about Osaka' }],
            drawing: {
              elements: [
                {
                  type: 'shape',
                  anchor: {
                    type: 'twoCellAnchor',
                    from: { col: 0, colOffset: 0, row: 0, rowOffset: 0 },
                    to: { col: 2, colOffset: 0, row: 2, rowOffset: 0 },
                  },
                  text: 'Callout text',
                },
              ],
            },
          },
        ],
      };

      const out = path.join(tmpDir, 'links-comments.xlsx');
      await generateNativeXlsx(protocol, out);
      const files = extractXlsx(out);
      expect(files.get('xl/sharedStrings.xml')).toContain('<rPh sb="0" eb="2">');
      expect(files.get('xl/sharedStrings.xml')).toContain('トウキョウ');
      expect(files.get('xl/worksheets/sheet1.xml')).toContain('<hyperlinks>');
      expect(files.get('xl/worksheets/sheet1.xml')).toContain('<legacyDrawing');
      expect(files.get('xl/comments1.xml')).toContain('Note about Osaka');
      expect(files.has('xl/drawings/vmlDrawing1.vml')).toBe(true);

      const distilled = await distillXlsxDesign(out);
      expect(distilled.sharedStringsPhonetic?.[0]?.runs?.[0]?.text).toBe('トウキョウ');
      expect(distilled.sheets[0].hyperlinks?.[0]?.target).toContain('example.com/tokyo');
      expect(distilled.sheets[0].comments?.[0]?.text).toContain('Note about Osaka');
      expect(distilled.sheets[0].drawing?.elements?.[0]?.text).toBe('Callout text');
    });
  });

  // ═══════════════════════════════════════════════════════════
  // Excel-authored package round-trip (no "repair" prompt)
  // ═══════════════════════════════════════════════════════════
  describe('Excel-authored package round-trip', () => {
    const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const NS_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';

    /** A minimal package shaped like the ones Excel / Google Sheets write. */
    function excelLikePackage(): Buffer {
      const zip = new AdmZip();
      const add = (name: string, xml: string) => zip.addFile(name, Buffer.from(xml, 'utf8'));
      add(
        '[Content_Types].xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/><Override PartName="/xl/metadata" ContentType="application/binary"/><Override ContentType="application/vnd.ms-office.docmark+xml" PartName="/docMetadata/docMark.xml"/></Types>`
      );
      add(
        '_rels/.rels',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId4" Type="http://schemas.microsoft.com/office/2026/09/relationships/docMark" Target="docMetadata/docMark.xml"/></Relationships>`
      );
      add(
        'docMetadata/docMark.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><docMark/>`
      );
      add(
        'xl/workbook.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets><sheet name="Lists" sheetId="1" r:id="rId1"/><sheet name="Entry" sheetId="2" r:id="rId2"/></sheets></workbook>`
      );
      add(
        'xl/_rels/workbook.xml.rels',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${NS_REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${NS_REL}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${NS_REL}/styles" Target="styles.xml"/><Relationship Id="rId4" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId5" Type="${NS_REL}/calcChain" Target="calcChain.xml"/><Relationship Id="rId6" Type="http://customschemas.google.com/relationships/workbookmetadata" Target="metadata"/></Relationships>`
      );
      add(
        'xl/styles.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS_MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`
      );
      add(
        'xl/sharedStrings.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS_MAIN}" count="2" uniqueCount="2"><si><t>あり</t></si><si><t>なし</t></si></sst>`
      );
      add(
        'xl/worksheets/sheet1.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS_MAIN}"><sheetData><row r="1" spans="1:1"><c r="A1" t="s"><v>0</v></c></row><row r="2" spans="1:1"><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>`
      );
      add(
        'xl/worksheets/sheet2.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac"><sheetFormatPr defaultRowHeight="15" customHeight="1" x14ac:dyDescent="0.15"/><sheetData>` +
          `<row r="1" spans="1:2" ht="20" customHeight="1"><c r="A1"><v>1</v></c><c r="B1" s="1" t="s"><v>0</v></c></row>` +
          `<row r="2" spans="1:2"><c r="A2"><f t="shared" ref="A2:A3" si="0">A1+1</f><v>2</v></c></row>` +
          `<row r="3" spans="1:2"><c r="A3"><f t="shared" si="0"/><v>3</v></c></row>` +
          `</sheetData><phoneticPr fontId="1"/><pageMargins left="0" right="0" top="0" bottom="0" header="0" footer="0"/>` +
          `<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:dataValidations count="1" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:dataValidation type="list" allowBlank="1"><x14:formula1><xm:f>Lists!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>B1:B3</xm:sqref></x14:dataValidation></x14:dataValidations><extLst><ext uri="nested"/></extLst></ext></extLst></worksheet>`
      );
      add(
        'xl/calcChain.xml',
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><calcChain xmlns="${NS_MAIN}"><c r="A2" i="2"/></calcChain>`
      );
      add('xl/metadata', 'opaque google metadata');
      return zip.toBuffer();
    }

    let out: Map<string, string>;
    let distilled: XlsxDesignProtocol;

    beforeAll(async () => {
      distilled = await distillXlsxDesign(excelLikePackage());
      const outPath = path.join(tmpDir, 'excel-like-roundtrip.xlsx');
      await generateNativeXlsx(distilled, outPath);
      out = extractXlsx(outPath);
    });

    it('reads cell type and style from <c>, not from the <f> or <row spans> inside', () => {
      const entry = distilled.sheets[1];
      const a2 = entry.rows[1].cells[0];
      expect(a2.type).toBeUndefined();
      expect(a2).toMatchObject({
        formula: 'A1+1',
        formulaType: 'shared',
        formulaRef: 'A2:A3',
        formulaSharedIndex: 0,
      });
      expect(entry.rows[2].cells[0]).toMatchObject({
        formulaType: 'shared',
        formulaSharedIndex: 0,
      });
      expect(entry.rows[0].styleIndex).toBeUndefined();
      expect(entry.rows[0].height).toBe(20);
    });

    it('writes shared formulas back with t/ref/si and never an invalid cell type', () => {
      const sheet = out.get('xl/worksheets/sheet2.xml')!;
      expect(sheet).not.toMatch(/<c [^>]*t="shared"/);
      expect(sheet).toContain('<f t="shared" ref="A2:A3" si="0">A1+1</f>');
      expect(sheet).toContain('<c r="A3"><f t="shared" si="0"/><v>3</v></c>');
      expect(sheet).not.toMatch(/<row r="1"[^>]* s="/);
    });

    it('keeps x14 dropdowns, phoneticPr and sheetFormatPr in schema order', () => {
      const sheet = out.get('xl/worksheets/sheet2.xml')!;
      expect(sheet).toContain('<x14:dataValidation type="list"');
      expect(sheet).toContain('<xm:f>Lists!$A$1:$A$2</xm:f>');
      expect(sheet).toContain('<extLst><ext uri="nested"/></extLst></ext></extLst>');
      expect(sheet).toContain('customHeight="1" x14ac:dyDescent="0.15"');
      const order = ['</sheetData>', '<phoneticPr', '<pageMargins', '<extLst>', '</worksheet>'].map(
        (t) => sheet.indexOf(t)
      );
      expect(order.every((pos, i) => pos >= 0 && (i === 0 || pos > order[i - 1]))).toBe(true);
    });

    it('drops parts the regenerated workbook no longer references (calcChain, Google metadata)', () => {
      expect(out.has('xl/calcChain.xml')).toBe(false);
      expect(out.has('xl/metadata')).toBe(false);
      expect(out.get('[Content_Types].xml')).not.toContain('calcChain');
    });

    it('keeps an extra root relationship and declares its content type', () => {
      expect(out.has('docMetadata/docMark.xml')).toBe(true);
      expect(out.get('_rels/.rels')).toContain('Target="docMetadata/docMark.xml"');
      expect(out.get('[Content_Types].xml')).toContain(
        '<Override PartName="/docMetadata/docMark.xml" ContentType="application/vnd.ms-office.docmark+xml"/>'
      );
    });

    it('declares a content type for every part in the package', () => {
      const ct = out.get('[Content_Types].xml')!;
      const defaults = [...ct.matchAll(/<Default Extension="([^"]+)"/g)].map((m) =>
        m[1].toLowerCase()
      );
      for (const name of out.keys()) {
        if (name === '[Content_Types].xml') continue;
        const base = path.posix.basename(name);
        const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1).toLowerCase() : '';
        expect(ct.includes(`PartName="/${name}"`) || defaults.includes(ext), name).toBe(true);
      }
    });

    it('uses the registered xr6 namespace on workbook.xml', () => {
      expect(out.get('xl/workbook.xml')).toContain(
        'xmlns:xr6="http://schemas.microsoft.com/office/spreadsheetml/2016/revision6"'
      );
    });
  });
});
