/**
 * Native DOCX Engine — lossless round-trip of formatting the structured model
 * does not represent (character-unit indents, w14 extensions, nested tables, …),
 * and the rawSig contract: untouched blocks are re-emitted verbatim, edited
 * blocks are rendered from their structured fields.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { safeMkdir, safeRmSync } from '@agent/core/secure-io';
import * as path from 'path';
import AdmZip from 'adm-zip';
import { pathResolver } from '@agent/core/index';
import { generateNativeDocx } from '../engine.js';
import { distillDocxDesign } from '@agent/core/media/docx-utils';
import { docxToMarkdown } from '@agent/core/media/protocol-to-markdown';
import {
  docxElementInner,
  listDocxChildElements,
  removeDocxElements,
  scrapeVerbatimText,
} from '@agent/core/media/docx-xml';
import {
  docxParagraphRuns,
  docxRowCells,
  docxTableRows,
} from '@agent/core/contracts/docx-protocol';
import type {
  DocxBlockContent,
  DocxDesignProtocol,
  DocxParagraph,
  DocxParagraphContent,
  DocxRun,
  DocxRunContent,
  DocxTableCell,
  DocxTableCellItem,
  DocxTableRow,
  DocxTableRowItem,
} from '@agent/core/contracts/docx-protocol';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';

// Paragraph formatting that East Asian contracts depend on; none of it is fully
// modelled by DocxParagraphProperties / DocxRunProperties.
const INDENTED_PPR =
  '<w:pPr><w:pStyle w:val="a3"/><w:widowControl/><w:adjustRightInd/>' +
  '<w:ind w:leftChars="0" w:left="425" w:firstLineChars="100" w:firstLine="213"/>' +
  '<w:rPr><w:rFonts w:ascii="ＭＳ Ｐ明朝" w:hAnsi="ＭＳ Ｐ明朝" w:hint="eastAsia"/><w:szCs w:val="21"/><w:lang w:eastAsia="ja-JP"/></w:rPr></w:pPr>';
const RUN_RPR =
  '<w:rPr><w:rFonts w:hAnsi="ＭＳ Ｐ明朝" w:hint="eastAsia"/><w:color w:val="000000" w:themeColor="text1"/>' +
  '<w:szCs w:val="21"/><w14:ligatures w14:val="standard"/></w:rPr>';

const NESTED_TABLE =
  '<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="1500"/></w:tblGrid>' +
  '<w:tr><w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>内側A</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>内側B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';

const DOCUMENT_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w14="${W14}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"><w:body>` +
  `<w:p>${INDENTED_PPR}<w:r>${RUN_RPR}<w:t>本契約は、甲が乙に業務を委託する。</w:t></w:r></w:p>` +
  `<w:p/>` +
  `<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>` +
  `<w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="4000"/></w:tblGrid>` +
  `<w:tr><w:trPr><w:cantSplit/></w:trPr>` +
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:tcMar><w:top w:w="100" w:type="dxa"/></w:tcMar></w:tcPr><w:p><w:r><w:t>業務委託料</w:t></w:r></w:p></w:tc>` +
  `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>総額</w:t></w:r></w:p>${NESTED_TABLE}<w:p/></w:tc>` +
  `</w:tr>` +
  `<w:tr><w:tc><w:p><w:r><w:t>支払期限</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>30日以内</w:t></w:r></w:p></w:tc></w:tr>` +
  `</w:tbl>` +
  `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1701" w:right="1701" w:bottom="1701" w:left="1701" w:header="851" w:footer="992" w:gutter="0"/><w:docGrid w:type="lines" w:linePitch="360"/></w:sectPr>` +
  `</w:body></w:document>`;

const FONT_TABLE =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts xmlns:w="${W}">` +
  `<w:font w:name="ＭＳ Ｐ明朝"><w:altName w:val="MS PMincho"/><w:panose1 w:val="02020600040205080304"/><w:charset w:val="80"/><w:family w:val="roman"/><w:pitch w:val="variable"/></w:font></w:fonts>`;

function buildSourceDocx(
  target: string,
  documentXml = DOCUMENT_XML,
  extra: {
    rels?: string;
    files?: Record<string, Buffer>;
    contentTypes?: string;
    packageRels?: string;
  } = {}
) {
  const zip = new AdmZip();
  zip.addFile(
    '[Content_Types].xml',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>` +
        `${extra.contentTypes ?? ''}</Types>`
    )
  );
  zip.addFile(
    '_rels/.rels',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/>${extra.packageRels ?? ''}</Relationships>`
    )
  );
  zip.addFile(
    'word/_rels/document.xml.rels',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId4" Type="${R}/fontTable" Target="fontTable.xml"/>${extra.rels ?? ''}</Relationships>`
    )
  );
  zip.addFile('word/document.xml', Buffer.from(documentXml));
  zip.addFile('word/fontTable.xml', Buffer.from(FONT_TABLE));
  for (const [name, data] of Object.entries(extra.files ?? {})) zip.addFile(name, data);
  zip.writeZip(target);
}

function partsOf(docxPath: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const e of new AdmZip(docxPath).getEntries()) {
    if (!e.isDirectory) files.set(e.entryName, e.getData().toString('utf8'));
  }
  return files;
}

const firstParagraph = (documentXml: string) =>
  documentXml.match(/<w:p>[\s\S]*?<\/w:p>/)?.[0] ?? '';

// Text runs are always written with xml:space="preserve"; that is equivalent markup.
const unpreserved = (xml: string) => xml.replace(/ xml:space="preserve"/g, '');

// ─── Typed accessors (no `any`): throw when the model has another shape ───

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
}

function hasType<U extends { type?: string }, K extends string>(
  value: U | undefined,
  type: K
): value is Extract<U, { type: K }> {
  return value?.type === type;
}

function block<K extends DocxBlockContent['type']>(
  blocks: DocxBlockContent[],
  index: number,
  type: K
): Extract<DocxBlockContent, { type: K }> {
  const b = blocks[index];
  if (!hasType(b, type)) throw new Error(`block ${index} is ${b?.type}, expected ${type}`);
  return b;
}

const paragraphAt = (blocks: DocxBlockContent[], index: number) =>
  block(blocks, index, 'paragraph').paragraph;

function item<K extends DocxParagraphContent['type']>(
  content: DocxParagraphContent[],
  index: number,
  type: K
): Extract<DocxParagraphContent, { type: K }> {
  const c = content[index];
  if (!hasType(c, type)) throw new Error(`content ${index} is ${c?.type}, expected ${type}`);
  return c;
}

const runAt = (p: DocxParagraph, index = 0) => item(p.content, index, 'run').run;

function textOf(run: DocxRun): string {
  return run.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

function plainRow(row: DocxTableRowItem | undefined): DocxTableRow {
  if (!row || row.type === 'sdt' || row.type === 'customXml' || row.type === 'rawXml')
    throw new Error('expected a row');
  return row;
}

function plainCell(cell: DocxTableCellItem | undefined): DocxTableCell {
  if (!cell || cell.type === 'sdt' || cell.type === 'customXml' || cell.type === 'rawXml')
    throw new Error('expected a cell');
  return cell;
}

describe('Native DOCX Engine — round-trip fidelity', () => {
  let tmpDir: string;
  let sourcePath: string;
  let design: DocxDesignProtocol;
  let roundTrip: Map<string, string>;

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    sourcePath = path.join(tmpDir, 'source.docx');
    buildSourceDocx(sourcePath);
    design = await distillDocxDesign(sourcePath);
    const out = path.join(tmpDir, 'roundtrip.docx');
    await generateNativeDocx(structuredClone(design), out);
    roundTrip = partsOf(out);
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('re-emits untouched paragraph and run properties verbatim', () => {
    const p = firstParagraph(roundTrip.get('word/document.xml')!);
    expect(p).toContain(INDENTED_PPR);
    expect(p).toContain(RUN_RPR);
  });

  it('keeps the source document root so w14 content stays declared', () => {
    const doc = roundTrip.get('word/document.xml')!;
    expect(doc).toMatch(new RegExp(`<w:document [^>]*xmlns:w14="${W14}"`));
    expect(doc).toContain('mc:Ignorable="w14"');
  });

  it('reads <w:sz> and <w:szCs> separately', () => {
    // The source run has only szCs; a prefix match used to invent sz=21.
    const run = runAt(paragraphAt(design.body, 0));
    expect(run.rPr?.szCs).toBe(21);
    expect(run.rPr?.sz).toBeUndefined();
  });

  it('models character-unit indents, font hints and language', () => {
    const pPr = must(paragraphAt(design.body, 0).pPr, 'pPr');
    expect(pPr.ind).toMatchObject({ leftChars: 0, left: 425, firstLineChars: 100, firstLine: 213 });
    expect(pPr.rPr?.rFonts?.hint).toBe('eastAsia');
    expect(pPr.rPr?.lang).toEqual({ eastAsia: 'ja-JP' });
  });

  it('keeps a table nested in a cell inside that cell', () => {
    const tables = design.body.filter((b) => b.type === 'table');
    expect(tables).toHaveLength(1);
    const outer = block(design.body, 2, 'table').table;
    expect(outer.tblGrid).toEqual([2000, 4000]);
    expect(outer.rows).toHaveLength(2);
    const firstRow = plainRow(outer.rows[0]);
    expect(firstRow.cells).toHaveLength(2);
    const cellBlocks = plainCell(firstRow.cells[1]).content.map((b) => b.type);
    expect(cellBlocks).toEqual(['paragraph', 'table', 'paragraph']);
    const lastRowCell = plainCell(plainRow(outer.rows[1]).cells[0]);
    expect(textOf(runAt(paragraphAt(lastRowCell.content, 0)))).toBe('支払期限');

    const doc = unpreserved(roundTrip.get('word/document.xml')!);
    expect(doc).toContain(NESTED_TABLE);
    expect(doc).toContain('<w:trPr><w:cantSplit/></w:trPr>');
    expect(doc).toContain('<w:tcMar><w:top w:w="100" w:type="dxa"/></w:tcMar>');
  });

  it('carries the source font table with a single relationship', () => {
    expect(roundTrip.get('word/fontTable.xml')).toBe(FONT_TABLE);
    const rels = roundTrip.get('word/_rels/document.xml.rels')!;
    expect(rels.match(/relationships\/fontTable"/g)).toHaveLength(1);
  });

  it('renders edited blocks from their fields and keeps what the model does not cover', async () => {
    const edited = structuredClone(design);
    const p = paragraphAt(edited.body, 0);
    must(must(p.pPr, 'pPr').ind, 'ind').left = 840; // edit the paragraph block
    must(runAt(p).rPr, 'rPr').bold = true; // edit the run block
    const out = path.join(tmpDir, 'edited.docx');
    await generateNativeDocx(edited, out);
    const para = firstParagraph(partsOf(out).get('word/document.xml')!);

    // Only the edited attribute changes: adjustRightInd (not modelled) and the
    // untouched nested rPr are carried over in schema order.
    expect(para).toContain(INDENTED_PPR.replace('w:left="425"', 'w:left="840"'));
    expect(para).toContain(
      '<w:r><w:rPr><w:rFonts w:hAnsi="ＭＳ Ｐ明朝" w:hint="eastAsia"/><w:b/>' +
        '<w:color w:val="000000" w:themeColor="text1"/><w:szCs w:val="21"/>' +
        '<w14:ligatures w14:val="standard"/></w:rPr>'
    );
  });

  it('drops a modelled member the caller removed, keeps unmodelled ones', async () => {
    const edited = structuredClone(design);
    delete must(paragraphAt(edited.body, 0).pPr, 'pPr').pStyle; // remove a modelled member
    const cell = plainCell(plainRow(block(edited.body, 2, 'table').table.rows[0]).cells[0]);
    must(must(cell.tcPr, 'tcPr').tcW, 'tcW').w = 2500; // tcMar is not modelled and must survive
    const out = path.join(tmpDir, 'removed.docx');
    await generateNativeDocx(edited, out);
    const doc = partsOf(out).get('word/document.xml')!;

    expect(firstParagraph(doc)).toContain(INDENTED_PPR.replace('<w:pStyle w:val="a3"/>', ''));
    expect(doc).toContain(
      '<w:tcPr><w:tcW w:w="2500" w:type="dxa"/><w:tcMar><w:top w:w="100" w:type="dxa"/></w:tcMar></w:tcPr>'
    );
  });

  it('writes an explicit false on/off property as an override', async () => {
    const edited = structuredClone(design);
    must(runAt(paragraphAt(edited.body, 0)).rPr, 'rPr').bold = false;
    const out = path.join(tmpDir, 'notbold.docx');
    await generateNativeDocx(edited, out);
    expect(firstParagraph(partsOf(out).get('word/document.xml')!)).toContain('<w:b w:val="0"/>');
  });

  it('keeps legacy rawXml-wins behaviour when no rawSig is present', async () => {
    const legacy = structuredClone(design);
    const pPr = must(paragraphAt(legacy.body, 0).pPr, 'pPr');
    delete pPr.rawSig;
    pPr.jc = 'center';
    const out = path.join(tmpDir, 'legacy.docx');
    await generateNativeDocx(legacy, out);
    expect(firstParagraph(partsOf(out).get('word/document.xml')!)).toContain(INDENTED_PPR);
  });
});

// Content controls (block, in a cell, run-level) and tracked changes.
const SDT_PR =
  '<w:sdtPr><w:rPr><w:rFonts w:hint="eastAsia"/></w:rPr><w:alias w:val="契約番号"/>' +
  '<w:tag w:val="contract-no"/><w:id w:val="-1734221"/><w:lock w:val="sdtLocked"/></w:sdtPr>';
const SDT_END_PR = '<w:sdtEndPr><w:rPr><w:b/></w:rPr></w:sdtEndPr>';
const BLOCK_SDT =
  `<w:sdt>${SDT_PR}${SDT_END_PR}<w:sdtContent>` +
  '<w:p><w:r><w:t>KY-2026-001</w:t></w:r></w:p></w:sdtContent></w:sdt>';
const CELL_SDT =
  '<w:sdt><w:sdtPr><w:alias w:val="署名者"/><w:tag w:val="signer"/></w:sdtPr><w:sdtContent>' +
  '<w:p><w:r><w:t>代表取締役</w:t></w:r></w:p></w:sdtContent></w:sdt>';
const RUN_SDT_PARA =
  '<w:p><w:r><w:t>日付: </w:t></w:r><w:sdt><w:sdtPr><w:alias w:val="日付"/><w:tag w:val="date"/>' +
  '<w:date w:fullDate="2026-12-02T00:00:00Z"><w:dateFormat w:val="yyyy/MM/dd"/></w:date></w:sdtPr>' +
  '<w:sdtContent><w:r><w:t>2026/12/02</w:t></w:r></w:sdtContent></w:sdt></w:p>';
const REVISION_PARA =
  '<w:p><w:r><w:t>支払は</w:t></w:r>' +
  '<w:del w:id="1" w:author="Reviewer &amp; Co" w:date="2026-12-01T09:00:00Z"><w:r><w:rPr><w:b/></w:rPr><w:delText>30日</w:delText></w:r></w:del>' +
  '<w:ins w:id="2" w:author="Reviewer &amp; Co" w:date="2026-12-01T09:00:00Z"><w:r><w:t>60日</w:t></w:r></w:ins>' +
  '<w:r><w:t>以内とする。</w:t></w:r></w:p>';

const CONTROLS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  BLOCK_SDT +
  `<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>` +
  `<w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${CELL_SDT}</w:tc></w:tr></w:tbl>` +
  RUN_SDT_PARA +
  REVISION_PARA +
  `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;

describe('Native DOCX Engine — content controls and tracked changes', () => {
  let tmpDir: string;
  let design: DocxDesignProtocol;
  let doc: string;

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-sdt-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'controls.docx');
    buildSourceDocx(source, CONTROLS_XML);
    design = await distillDocxDesign(source);
    const out = path.join(tmpDir, 'controls-roundtrip.docx');
    await generateNativeDocx(structuredClone(design), out);
    doc = unpreserved(partsOf(out).get('word/document.xml')!);
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('models a block content control with its properties and editable content', () => {
    const sdt = block(design.body, 0, 'sdt');
    expect(sdt.sdtPrXml).toBe(SDT_PR);
    expect(sdt.sdtEndPrXml).toBe(SDT_END_PR);
    expect(textOf(runAt(paragraphAt(sdt.content, 0)))).toBe('KY-2026-001');
    const cell = plainCell(plainRow(block(design.body, 1, 'table').table.rows[0]).cells[0]);
    expect(cell.content.map((b) => b.type)).toEqual(['sdt']);
  });

  it('round-trips block, cell and run-level content controls unchanged', () => {
    expect(doc).toContain(BLOCK_SDT);
    expect(doc).toContain(`<w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${CELL_SDT}</w:tc>`);
    expect(doc).toContain(RUN_SDT_PARA);
  });

  it('round-trips tracked insertions and deletions unchanged', () => {
    expect(doc).toContain(REVISION_PARA);
  });

  it('keeps deleted text out of the live text', () => {
    const md = docxToMarkdown(design);
    expect(md).toContain('支払は60日以内とする。');
    expect(md).not.toContain('30日');
    expect(md).toContain('日付: 2026/12/02');
    expect(md).toContain('KY-2026-001');
    expect(md).toContain('代表取締役');
  });

  it('still writes sdtPr / sdtEndPr after the content is edited', async () => {
    const edited = structuredClone(design);
    const run = runAt(paragraphAt(block(edited.body, 0, 'sdt').content, 0));
    run.content = [{ type: 'text', text: 'KY-2026-999' }];
    const out = path.join(tmpDir, 'controls-edited.docx');
    await generateNativeDocx(edited, out);
    expect(unpreserved(partsOf(out).get('word/document.xml')!)).toContain(
      BLOCK_SDT.replace('KY-2026-001', 'KY-2026-999')
    );
  });
});

// Wrapped rows / cells, moves, custom markup and property-change history.
const REV = 'w:author="Reviewer" w:date="2026-12-01T09:00:00Z"';
const TBL_PR =
  '<w:tblPr><w:tblW w:w="4000" w:type="dxa"/>' +
  `<w:tblPrChange w:id="20" ${REV}><w:tblPr><w:tblW w:w="3000" w:type="dxa"/><w:jc w:val="center"/></w:tblPr></w:tblPrChange></w:tblPr>`;
const INS_ROW_TR_PR = `<w:trPr><w:trHeight w:val="400"/><w:ins w:id="21" ${REV}/></w:trPr>`;
const CELL_INS_TC_PR = `<w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:cellIns w:id="22" ${REV}/></w:tcPr>`;
const CELL_SDT_WRAP =
  '<w:sdt><w:sdtPr><w:alias w:val="単価"/><w:tag w:val="price"/></w:sdtPr><w:sdtContent><w:tc>' +
  `<w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:tcPrChange w:id="23" ${REV}><w:tcPr><w:tcW w:w="1500" w:type="dxa"/></w:tcPr></w:tcPrChange></w:tcPr>` +
  '<w:p><w:r><w:t>1,000円</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt>';
const ROW_SDT_PR =
  '<w:sdtPr><w:alias w:val="明細行"/><w:tag w:val="line-items"/><w15:repeatingSection/></w:sdtPr>';
const ROW_SDT =
  `<w:sdt>${ROW_SDT_PR}<w:sdtContent><w:tr>` +
  `<w:trPr><w:trPrChange w:id="24" ${REV}><w:trPr><w:cantSplit/></w:trPr></w:trPrChange></w:trPr>` +
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:cellDel w:id="25" ${REV}/></w:tcPr><w:p><w:r><w:t>保守</w:t></w:r></w:p></w:tc>` +
  `<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:cellMerge w:id="26" ${REV} w:vMerge="rest"/></w:tcPr><w:p><w:r><w:t>500円</w:t></w:r></w:p></w:tc>` +
  '</w:tr></w:sdtContent></w:sdt>';
const ROW_CUSTOM_XML =
  '<w:customXml w:uri="urn:kyberion:test" w:element="row"><w:customXmlPr><w:attr w:name="kind" w:val="total"/></w:customXmlPr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>合計</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1,500円</w:t></w:r></w:p></w:tc></w:tr></w:customXml>';
const WRAPPED_TABLE =
  `<w:tbl>${TBL_PR}<w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>` +
  `<w:tr>${INS_ROW_TR_PR}<w:tc>${CELL_INS_TC_PR}<w:p><w:r><w:t>品目</w:t></w:r></w:p></w:tc>${CELL_SDT_WRAP}</w:tr>` +
  `${ROW_SDT}${ROW_CUSTOM_XML}</w:tbl>`;
const BODY_MOVE_START = `<w:moveFromRangeStart w:id="34" ${REV} w:name="move2"/>`;
const BODY_MOVE_END = '<w:moveFromRangeEnd w:id="34"/>';
const MOVE_FROM_PARA =
  `<w:p><w:moveFromRangeStart w:id="30" ${REV} w:name="move1"/>` +
  `<w:moveFrom w:id="31" ${REV}><w:r><w:t>第5条を移動する。</w:t></w:r></w:moveFrom>` +
  '<w:moveFromRangeEnd w:id="30"/></w:p>';
const MOVE_TO_PARA =
  `<w:p><w:moveToRangeStart w:id="32" ${REV} w:name="move1"/>` +
  `<w:moveTo w:id="33" ${REV}><w:r><w:t>第5条を移動する。</w:t></w:r></w:moveTo>` +
  '<w:moveToRangeEnd w:id="32"/></w:p>';
const SMART_TAG_PARA =
  '<w:p><w:smartTag w:uri="urn:schemas-microsoft-com:office:smarttags" w:element="PersonName">' +
  '<w:smartTagPr><w:attr w:name="ProductID" w:val="山田"/></w:smartTagPr>' +
  `<w:ins w:id="40" ${REV}><w:r><w:t>山田</w:t></w:r></w:ins>` +
  `<w:del w:id="41" ${REV}><w:r><w:delText>田中</w:delText></w:r></w:del></w:smartTag>` +
  '<w:customXml w:uri="urn:kyberion:test" w:element="party">' +
  '<w:sdt><w:sdtPr><w:tag w:val="party-name"/></w:sdtPr><w:sdtContent><w:r><w:t>株式会社テスト</w:t></w:r></w:sdtContent></w:sdt>' +
  `<w:moveTo w:id="42" ${REV}><w:r><w:t>（乙）</w:t></w:r></w:moveTo></w:customXml></w:p>`;
const BLOCK_CUSTOM_XML =
  '<w:customXml w:uri="urn:kyberion:test" w:element="clause"><w:customXmlPr><w:attr w:name="no" w:val="7"/></w:customXmlPr>' +
  '<w:p><w:r><w:t>第7条（秘密保持）</w:t></w:r></w:p>' +
  '<w:sdt><w:sdtPr><w:tag w:val="clause-7-body"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>秘密を保持する。</w:t></w:r></w:p></w:sdtContent></w:sdt>' +
  '</w:customXml>';
const P_PR_CHANGE = `<w:pPrChange w:id="51" ${REV}><w:pPr><w:pStyle w:val="a4"/><w:jc w:val="left"/><w:ind w:left="200"/></w:pPr></w:pPrChange>`;
const MARK_INS = `<w:ins w:id="50" ${REV}/>`;
const R_PR_CHANGE = `<w:rPrChange w:id="52" ${REV}><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:rPrChange>`;
const HISTORY_PARA =
  `<w:p><w:pPr><w:pStyle w:val="a3"/><w:rPr>${MARK_INS}<w:b/></w:rPr>${P_PR_CHANGE}</w:pPr>` +
  `<w:r><w:rPr><w:i/>${R_PR_CHANGE}</w:rPr><w:t>改訂条項</w:t></w:r></w:p>`;
const SECT_PR_CHANGE = `<w:sectPrChange w:id="60" ${REV}><w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/></w:sectPr></w:sectPrChange>`;
const BODY_SECT_PR =
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
  '<w:pgMar w:top="1701" w:right="1701" w:bottom="1701" w:left="1701" w:header="851" w:footer="992" w:gutter="0"/>' +
  `${SECT_PR_CHANGE}</w:sectPr>`;

const HISTORY_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w:body>` +
  WRAPPED_TABLE +
  BODY_MOVE_START +
  MOVE_FROM_PARA +
  BODY_MOVE_END +
  MOVE_TO_PARA +
  SMART_TAG_PARA +
  BLOCK_CUSTOM_XML +
  HISTORY_PARA +
  BODY_SECT_PR +
  `</w:body></w:document>`;

describe('Native DOCX Engine — wrapped rows/cells, moves, custom markup and change history', () => {
  let tmpDir: string;
  let design: DocxDesignProtocol;
  let doc: string;

  const render = async (protocol: DocxDesignProtocol, name: string) => {
    const out = path.join(tmpDir, name);
    await generateNativeDocx(protocol, out);
    return unpreserved(partsOf(out).get('word/document.xml')!);
  };

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-history-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'history.docx');
    buildSourceDocx(source, HISTORY_XML);
    design = await distillDocxDesign(source);
    doc = await render(structuredClone(design), 'history-roundtrip.docx');
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips the whole body unchanged', () => {
    const body = HISTORY_XML.slice(HISTORY_XML.indexOf('<w:body>'));
    expect(doc.slice(doc.indexOf('<w:body>'))).toBe(body);
  });

  it('models row- and cell-level content controls and custom markup as editable wrappers', () => {
    const rows = block(design.body, 0, 'table').table.rows;
    expect(rows.map((r) => r.type ?? 'row')).toEqual(['row', 'sdt', 'customXml']);
    const firstRow = plainRow(rows[0]);
    expect(firstRow.cells.map((c) => c.type ?? 'cell')).toEqual(['cell', 'sdt']);

    const rowSdt = rows[1];
    if (rowSdt.type !== 'sdt') throw new Error('expected a row sdt');
    expect(rowSdt.sdtPrXml).toBe(ROW_SDT_PR);
    const rowCustom = rows[2];
    if (rowCustom.type !== 'customXml') throw new Error('expected a row customXml');
    expect(rowCustom.attrs).toBe('w:uri="urn:kyberion:test" w:element="row"');
    expect(rowCustom.propsXml).toBe(
      '<w:customXmlPr><w:attr w:name="kind" w:val="total"/></w:customXmlPr>'
    );
    expect(docxTableRows(rows)).toHaveLength(3);
    expect(docxRowCells(firstRow.cells)).toHaveLength(2);
  });

  it('reads current properties, not the previous ones held by *Change', () => {
    const tblPr = block(design.body, 0, 'table').table.tblPr;
    expect(tblPr?.tblW?.w).toBe(4000);
    expect(tblPr?.jc).toBeUndefined();
    const rowSdt = block(design.body, 0, 'table').table.rows[1];
    if (rowSdt.type !== 'sdt') throw new Error('expected a row sdt');
    expect(plainRow(rowSdt.rows[0]).trPr?.cantSplit).toBeUndefined();

    const p = paragraphAt(design.body, 7);
    expect(p.pPr?.pStyle).toBe('a3');
    expect(p.pPr?.jc).toBeUndefined();
    expect(p.pPr?.ind).toBeUndefined();
    expect(p.pPr?.rPr?.bold).toBe(true);
    const run = runAt(p);
    expect(run.rPr?.italic).toBe(true);
    expect(run.rPr?.bold).toBeUndefined();
    expect(run.rPr?.sz).toBeUndefined();
    expect(textOf(run)).toBe('改訂条項');

    expect(design.sections[0]?.pgSz).toEqual({ w: 11906, h: 16838 });
  });

  it('models moves, smart tags and run-level custom markup', () => {
    const from = paragraphAt(design.body, 2);
    expect(from.content.map((c) => c.type)).toEqual(['rawXml', 'moveFrom', 'rawXml']);
    expect(block(design.body, 1, 'rawXml').xml).toBe(BODY_MOVE_START);
    const smart = item(paragraphAt(design.body, 5).content, 0, 'smartTag');
    expect(smart.attrs).toBe(
      'w:uri="urn:schemas-microsoft-com:office:smarttags" w:element="PersonName"'
    );
    expect(smart.content.map((c) => c.type)).toEqual(['ins', 'del']);
    const custom = item(paragraphAt(design.body, 5).content, 1, 'customXml');
    expect(custom.propsXml).toBeUndefined();
    expect(custom.content.map((c) => c.type)).toEqual(['sdt', 'moveTo']);
    expect(block(design.body, 6, 'customXml').content.map((b) => b.type)).toEqual([
      'paragraph',
      'sdt',
    ]);
  });

  it('keeps deleted and moved-from text out of the live text', () => {
    const md = docxToMarkdown(design);
    expect(md.match(/第5条を移動する。/g)).toHaveLength(1);
    expect(md).toContain('山田株式会社テスト（乙）');
    expect(md).not.toContain('田中');
    expect(md).toContain('保守');
    expect(md).toContain('1,000円');
    expect(md).toContain('合計');
    expect(md).toContain('第7条（秘密保持）');
    expect(md).toContain('秘密を保持する。');
  });

  it('keeps wrappers and revision markers when the content inside is edited', async () => {
    const edited = structuredClone(design);
    const rows = block(edited.body, 0, 'table').table.rows;
    const rowSdt = rows[1];
    if (rowSdt.type !== 'sdt') throw new Error('expected a row sdt');
    runAt(paragraphAt(plainCell(plainRow(rowSdt.rows[0]).cells[0]).content, 0)).content = [
      { type: 'text', text: '保守（年額）' },
    ];
    const cellSdt = plainRow(rows[0]).cells[1];
    if (cellSdt.type !== 'sdt') throw new Error('expected a cell sdt');
    runAt(paragraphAt(plainCell(cellSdt.cells[0]).content, 0)).content = [
      { type: 'text', text: '1,200円' },
    ];
    const smart = item(paragraphAt(edited.body, 5).content, 0, 'smartTag');
    runAt({ content: item(smart.content, 0, 'ins').content }).content = [
      { type: 'text', text: '山本' },
    ];
    const moveTo = item(paragraphAt(edited.body, 4).content, 1, 'moveTo');
    runAt({ content: moveTo.content }).content = [{ type: 'text', text: '第6条を移動する。' }];
    const clause = block(edited.body, 6, 'customXml');
    runAt(paragraphAt(clause.content, 0)).content = [{ type: 'text', text: '第8条（秘密保持）' }];

    const out = await render(edited, 'history-content-edited.docx');
    expect(out).toContain(ROW_SDT.replace('保守', '保守（年額）'));
    expect(out).toContain(CELL_SDT_WRAP.replace('1,000円', '1,200円'));
    expect(out).toContain(SMART_TAG_PARA.replace('<w:t>山田</w:t>', '<w:t>山本</w:t>'));
    expect(out).toContain(MOVE_TO_PARA.replace('第5条', '第6条'));
    expect(out).toContain(MOVE_FROM_PARA);
    expect(out).toContain(BLOCK_CUSTOM_XML.replace('第7条', '第8条'));
  });

  it('keeps row/cell revisions and *Change history when the properties are edited', async () => {
    const edited = structuredClone(design);
    const table = block(edited.body, 0, 'table').table;
    must(table.tblPr, 'tblPr').jc = 'right';
    const firstRow = plainRow(table.rows[0]);
    must(must(firstRow.trPr, 'trPr').trHeight, 'trHeight').val = 500;
    must(must(plainCell(firstRow.cells[0]).tcPr, 'tcPr').tcW, 'tcW').w = 2100;
    const rowSdt = table.rows[1];
    if (rowSdt.type !== 'sdt') throw new Error('expected a row sdt');
    const sdtRow = plainRow(rowSdt.rows[0]);
    must(sdtRow.trPr, 'trPr').cantSplit = true;
    must(must(plainCell(sdtRow.cells[0]).tcPr, 'tcPr').tcW, 'tcW').w = 1900;
    must(must(plainCell(sdtRow.cells[1]).tcPr, 'tcPr').tcW, 'tcW').w = 2100;
    const p = paragraphAt(edited.body, 7);
    must(p.pPr, 'pPr').jc = 'center';
    must(must(p.pPr, 'pPr').rPr, 'pPr.rPr').italic = true;
    must(runAt(p).rPr, 'rPr').underline = 'single';
    must(must(edited.sections[0], 'section').pgMar, 'pgMar').top = 1800;

    const out = await render(edited, 'history-props-edited.docx');
    expect(out).toContain(TBL_PR.replace('<w:tblPrChange', '<w:jc w:val="right"/><w:tblPrChange'));
    expect(out).toContain(INS_ROW_TR_PR.replace('w:val="400"', 'w:val="500"'));
    expect(out).toContain(CELL_INS_TC_PR.replace('w:w="2000"', 'w:w="2100"'));
    expect(out).toContain(`<w:trPr><w:cantSplit/><w:trPrChange w:id="24" ${REV}>`);
    expect(out).toContain(
      `<w:tcPr><w:tcW w:w="1900" w:type="dxa"/><w:cellDel w:id="25" ${REV}/></w:tcPr>`
    );
    expect(out).toContain(
      `<w:tcPr><w:tcW w:w="2100" w:type="dxa"/><w:cellMerge w:id="26" ${REV} w:vMerge="rest"/></w:tcPr>`
    );
    expect(out).toContain(
      `<w:pPr><w:pStyle w:val="a3"/><w:jc w:val="center"/><w:rPr>${MARK_INS}<w:b/><w:i/></w:rPr>${P_PR_CHANGE}</w:pPr>`
    );
    expect(out).toContain(`<w:r><w:rPr><w:i/><w:u w:val="single"/>${R_PR_CHANGE}</w:rPr>`);
    expect(out).toContain(
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
        '<w:pgMar w:top="1800" w:right="1701" w:bottom="1701" w:left="1701" w:header="851" w:footer="992" w:gutter="0"/>' +
        `${SECT_PR_CHANGE}</w:sectPr>`
    );
  });
});

// Images in hyperlinks, positioned markers, block-level revisions, open enumerations.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
);
const DRAWING =
  '<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="95250" cy="95250"/>' +
  '<wp:docPr id="1" name="Logo"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
  '<pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr>' +
  '<pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr/></pic:pic>' +
  '</a:graphicData></a:graphic></wp:inline></w:drawing>';
const LINKED_IMAGE_SDT =
  '<w:sdt><w:sdtPr><w:tag w:val="logo"/></w:sdtPr><w:sdtContent>' +
  `<w:p><w:ins w:id="70" ${REV}><w:hyperlink r:id="rIdLink"><w:r>${DRAWING}</w:r></w:hyperlink></w:ins></w:p>` +
  '</w:sdtContent></w:sdt>';
const PARA_MARKERS =
  '<w:p><w:permStart w:id="80" w:edGrp="everyone"/><w:proofErr w:type="spellStart"/><w:commentRangeStart w:id="81"/>' +
  '<w:r><w:t>甲乙</w:t></w:r><w:proofErr w:type="spellEnd"/><w:commentRangeEnd w:id="81"/>' +
  '<w:r><w:commentReference w:id="81"/></w:r><w:permEnd w:id="80"/>' +
  '<w:bookmarkStart w:id="82" w:name="para"/><w:r><w:t>協議する。</w:t></w:r><w:bookmarkEnd w:id="82"/></w:p>';
const BLOCK_MARKERS =
  '<w:bookmarkStart w:id="83" w:name="section"/>' +
  `<w:customXmlInsRangeStart w:id="84" ${REV}/><w:p><w:r><w:t>区間</w:t></w:r></w:p><w:customXmlInsRangeEnd w:id="84"/>` +
  `<w:customXmlDelRangeStart w:id="85" ${REV}/><w:customXmlDelRangeEnd w:id="85"/>` +
  `<w:customXmlMoveFromRangeStart w:id="86" ${REV}/><w:customXmlMoveFromRangeEnd w:id="86"/>` +
  `<w:customXmlMoveToRangeStart w:id="87" ${REV}/><w:customXmlMoveToRangeEnd w:id="87"/>` +
  '<w:permStart w:id="88" w:edGrp="everyone"/><w:permEnd w:id="88"/><w:bookmarkEnd w:id="83"/>';
const BLOCK_INS = `<w:ins w:id="90" ${REV}><w:p><w:r><w:t>第9条（新設）</w:t></w:r></w:p></w:ins>`;
const BLOCK_DEL = `<w:del w:id="91" ${REV}><w:p><w:r><w:t>旧第9条</w:t></w:r></w:p></w:del>`;
const OPEN_ENUM_TC_PR = '<w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:vAlign w:val="both"/></w:tcPr>';
const GAPS_TABLE =
  '<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr>' +
  `<w:tc>${OPEN_ENUM_TC_PR}<w:bookmarkStart w:id="89" w:name="cell"/>` +
  `<w:del w:id="92" ${REV}><w:p><w:r><w:t>旧セル文</w:t></w:r></w:p></w:del>` +
  '<w:p><w:r><w:t>新セル文</w:t></w:r></w:p><w:bookmarkEnd w:id="89"/></w:tc></w:tr></w:tbl>';
const OPEN_ENUM_PARA =
  '<w:p><w:pPr><w:jc w:val="start"/></w:pPr><w:r><w:t>開始揃え</w:t></w:r></w:p>';

const GAPS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}"` +
  ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
  ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
  ' xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>' +
  LINKED_IMAGE_SDT +
  PARA_MARKERS +
  BLOCK_MARKERS +
  BLOCK_INS +
  BLOCK_DEL +
  GAPS_TABLE +
  OPEN_ENUM_PARA +
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>';
const GAPS_RELS =
  `<Relationship Id="rIdImg" Type="${R}/image" Target="media/image1.png"/>` +
  `<Relationship Id="rIdLink" Type="${R}/hyperlink" Target="https://example.com/" TargetMode="External"/>`;

describe('Native DOCX Engine — linked images, markers, block revisions and open enumerations', () => {
  let tmpDir: string;
  let design: DocxDesignProtocol;
  let roundTrip: Map<string, string>;
  let doc: string;

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-gaps-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'gaps.docx');
    buildSourceDocx(source, GAPS_XML, {
      rels: GAPS_RELS,
      files: { 'word/media/image1.png': PNG },
    });
    design = await distillDocxDesign(source, { embedImages: true });
    const out = path.join(tmpDir, 'gaps-roundtrip.docx');
    await generateNativeDocx(structuredClone(design), out);
    roundTrip = partsOf(out);
    doc = unpreserved(must(roundTrip.get('word/document.xml'), 'document.xml'));
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips the whole body unchanged', () => {
    expect(doc.slice(doc.indexOf('<w:body>'))).toBe(GAPS_XML.slice(GAPS_XML.indexOf('<w:body>')));
  });

  it('embeds an image inside a hyperlink inside a revision inside a content control', () => {
    const runs = docxParagraphRuns(paragraphAt(block(design.body, 0, 'sdt').content, 0).content);
    const drawing = runs.flatMap((r) => r.content).find((c) => c.type === 'drawing');
    expect(drawing?.type === 'drawing' && drawing.drawing.imageData).toBe(PNG.toString('base64'));
    const media = new AdmZip(path.join(tmpDir, 'gaps-roundtrip.docx')).getEntry(
      'word/media/image1.png'
    );
    expect(media?.getData().equals(PNG)).toBe(true);
  });

  it('keeps positioned markers between blocks and inside paragraphs', () => {
    expect(design.body.map((b) => b.type)).toEqual([
      'sdt',
      'paragraph',
      ...Array<'rawXml'>(2).fill('rawXml'),
      'paragraph',
      ...Array<'rawXml'>(10).fill('rawXml'),
      'ins',
      'del',
      'table',
      'paragraph',
    ]);
    expect(paragraphAt(design.body, 1).content.map((c) => c.type)).toEqual([
      'rawXml',
      'rawXml',
      'rawXml',
      'run',
      'rawXml',
      'rawXml',
      'run',
      'rawXml',
      'bookmarkStart',
      'run',
      'bookmarkEnd',
    ]);
    const cell = plainCell(plainRow(block(design.body, 17, 'table').table.rows[0]).cells[0]);
    expect(cell.content.map((b) => b.type)).toEqual(['rawXml', 'del', 'paragraph', 'rawXml']);
  });

  it('keeps block-level revisions editable and out of the live text when deleted', async () => {
    const md = docxToMarkdown(design);
    expect(md).toContain('第9条（新設）');
    expect(md).not.toContain('旧第9条');
    expect(md).toContain('新セル文');
    expect(md).not.toContain('旧セル文');

    const edited = structuredClone(design);
    runAt(paragraphAt(block(edited.body, 15, 'ins').content, 0)).content = [
      { type: 'text', text: '第10条（新設）' },
    ];
    const out = path.join(tmpDir, 'gaps-block-edited.docx');
    await generateNativeDocx(edited, out);
    expect(unpreserved(must(partsOf(out).get('word/document.xml'), 'document.xml'))).toContain(
      BLOCK_INS.replace('第9条', '第10条') + BLOCK_DEL
    );
  });

  it('keeps enumeration values the model does not list through an edited round trip', async () => {
    expect(paragraphAt(design.body, 18).pPr?.jc).toBe('start');
    const edited = structuredClone(design);
    const cell = plainCell(plainRow(block(edited.body, 17, 'table').table.rows[0]).cells[0]);
    expect(cell.tcPr?.vAlign).toBe('both');
    must(must(cell.tcPr, 'tcPr').tcW, 'tcW').w = 3100;
    must(paragraphAt(edited.body, 18).pPr, 'pPr').keepNext = true;
    const out = path.join(tmpDir, 'gaps-enum-edited.docx');
    await generateNativeDocx(edited, out);
    const editedDoc = must(partsOf(out).get('word/document.xml'), 'document.xml');
    expect(editedDoc).toContain(OPEN_ENUM_TC_PR.replace('w:w="3000"', 'w:w="3100"'));
    expect(editedDoc).toContain('<w:pPr><w:keepNext/><w:jc w:val="start"/></w:pPr>');
  });
});

// VML / DrawingML textboxes, OLE objects, unmodelled run and paragraph children,
// markers between rows and cells, and the parts their relationships point at.
const VML_NS =
  ' xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"' +
  ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
  ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"' +
  ' xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const VML_TEXTBOX =
  '<w:r><w:pict><v:shape id="tb1" type="#_x0000_t202" style="width:120pt;height:60pt"><v:textbox><w:txbxContent>' +
  '<w:p><w:r><w:pict><v:shape id="pic1" style="width:10pt;height:10pt"><v:imagedata r:id="rId1" o:title=""/></v:shape></w:pict></w:r>' +
  '<w:r><w:t>VML枠内</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>';
const TEXTBOX_IMAGE =
  '<w:drawing><wp:inline><wp:extent cx="95250" cy="95250"/><wp:docPr id="7" name="TxImg"/><a:graphic>' +
  '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="TxImg"/><pic:cNvPicPr/></pic:nvPicPr>' +
  '<pic:blipFill><a:blip r:embed="rIdTxImg"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>';
const ALT_TEXTBOX =
  '<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="1270000" cy="635000"/><wp:docPr id="8" name="Box"/>' +
  '<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr/><wps:txbx><w:txbxContent>' +
  `<w:p><w:r>${TEXTBOX_IMAGE}</w:r><w:r><w:t>図形枠内</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>` +
  '<mc:Fallback><w:pict><v:shape id="box" style="width:100pt;height:50pt"><v:textbox><w:txbxContent><w:p><w:r><w:t>図形枠内</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>' +
  '</mc:AlternateContent></w:r>';
const OLE_OBJECT =
  '<w:r><w:object w:dxaOrig="1440" w:dyaOrig="960"><v:shape id="ole1" style="width:72pt;height:48pt"><v:imagedata r:id="rIdEmf" o:title=""/></v:shape>' +
  '<o:OLEObject Type="Embed" ProgID="Package" ShapeID="ole1" DrawAspect="Icon" ObjectID="_1" r:id="rId2"/></w:object></w:r>';
const RUN_CHILDREN =
  '<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/><w:t>右</w:t><w:dayShort/><w:pgNum/>' +
  '<w:br w:type="page" w:clear="all"/><w:tab/><w:sym w:font="Wingdings" w:char="F0FC"/><w:t xml:space="preserve"> 末尾</w:t></w:r>';
const RUBY =
  '<w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="center"/></w:rubyPr><w:rt><w:r><w:t>こう</w:t></w:r></w:rt>' +
  '<w:rubyBase><w:r><w:t>甲</w:t></w:r></w:rubyBase></w:ruby></w:r>';
const PARA_CHILDREN =
  '<w:fldSimple w:instr=" PAGE "><w:r><w:t>7</w:t></w:r></w:fldSimple>' +
  '<w:dir w:val="rtl"><w:r><w:t>RTL</w:t></w:r></w:dir>' +
  '<w:hyperlink r:id="rIdLink" w:tooltip="例" w:history="1"><w:r><w:t>リンク</w:t></w:r></w:hyperlink>' +
  '<m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath>';
const TBL_PR_EX =
  '<w:tblPrEx><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders></w:tblPrEx>';
const MARKED_TABLE =
  '<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>' +
  `<w:bookmarkStart w:id="95" w:name="rows"/><w:tr>${TBL_PR_EX}<w:trPr><w:cantSplit/></w:trPr><w:commentRangeStart w:id="96"/>` +
  '<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>行セル</w:t></w:r></w:p></w:tc>' +
  '<w:commentRangeEnd w:id="96"/></w:tr><w:bookmarkEnd w:id="95"/></w:tbl>';
const OBJECTS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}"` +
  ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
  ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
  ` xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"${VML_NS}><w:body>` +
  `<w:p>${VML_TEXTBOX}${ALT_TEXTBOX}</w:p>` +
  `<w:p>${OLE_OBJECT}${RUN_CHILDREN}${RUBY}</w:p>` +
  `<w:p>${PARA_CHILDREN}</w:p>` +
  '<m:oMathPara><m:oMath><m:r><m:t>y=2</m:t></m:r></m:oMath></m:oMathPara>' +
  '<w:altChunk r:id="rIdChunk"/>' +
  MARKED_TABLE +
  '<w:sectPr><w:headerReference w:type="default" r:id="rIdHdr"/><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>';
const HEADER_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="${W}" xmlns:r="${R}"${VML_NS}>` +
  '<w:p><w:r><w:pict><v:shape id="wm" style="width:20pt;height:20pt"><v:imagedata r:id="rIdH1" o:title=""/></v:shape></w:pict></w:r></w:p></w:hdr>';
const REL = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`;
const OBJECTS_RELS =
  REL('rId1', 'image', 'media/image1.png') +
  REL('rId2', 'oleObject', 'embeddings/oleObject1.bin') +
  REL('rIdEmf', 'image', 'media/image2.png') +
  REL('rIdTxImg', 'image', 'media/image3.png') +
  REL('rIdChunk', 'aFChunk', 'chunk.html') +
  REL('rIdHdr', 'header', 'header1.xml') +
  REL('rIdUnused', 'image', 'media/unused.png') +
  `<Relationship Id="rIdLink" Type="${R}/hyperlink" Target="https://example.com/" TargetMode="External"/>`;
const OLE_BIN = Buffer.from('OLE-BINARY-PAYLOAD');
const CHUNK_HTML = '<html><body><p>差込</p></body></html>';
const OBJECTS_CONTENT_TYPES =
  '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>' +
  '<Override PartName="/word/chunk.html" ContentType="text/html"/>';

describe('Native DOCX Engine — VML / textboxes / OLE objects and unmodelled children', () => {
  let tmpDir: string;
  let design: DocxDesignProtocol;
  let roundTrip: Map<string, string>;
  let doc: string;
  const out = () => path.join(tmpDir, 'objects-roundtrip.docx');

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-objects-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'objects.docx');
    buildSourceDocx(source, OBJECTS_XML, {
      rels: OBJECTS_RELS,
      contentTypes: OBJECTS_CONTENT_TYPES,
      files: {
        'word/media/image1.png': PNG,
        'word/media/image2.png': PNG,
        'word/media/image3.png': PNG,
        'word/media/image4.png': PNG,
        'word/media/unused.png': PNG,
        'word/embeddings/oleObject1.bin': OLE_BIN,
        'word/chunk.html': Buffer.from(CHUNK_HTML),
        'word/header1.xml': Buffer.from(HEADER_XML),
        'word/_rels/header1.xml.rels': Buffer.from(
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            `${REL('rIdH1', 'image', 'media/image4.png')}</Relationships>`
        ),
      },
    });
    design = await distillDocxDesign(source, { embedImages: true });
    await generateNativeDocx(structuredClone(design), out());
    roundTrip = partsOf(out());
    doc = unpreserved(must(roundTrip.get('word/document.xml'), 'document.xml'));
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('round-trips the whole body unchanged', () => {
    expect(doc.slice(doc.indexOf('<w:body>'))).toBe(
      unpreserved(OBJECTS_XML.slice(OBJECTS_XML.indexOf('<w:body>')))
    );
  });

  it('keeps unmodelled run, paragraph, row and cell children in place', () => {
    const objectRuns = paragraphAt(design.body, 1).content;
    expect(runAt(paragraphAt(design.body, 0), 0).content.map((c) => c.type)).toEqual(['textbox']);
    expect(item(objectRuns, 1, 'run').run.content.map((c) => c.type)).toEqual([
      'rawXml',
      'text',
      'rawXml',
      'rawXml',
      'rawXml',
      'tab',
      'sym',
      'text',
    ]);
    expect(paragraphAt(design.body, 2).content.map((c) => c.type)).toEqual([
      'fldSimple',
      'dir',
      'hyperlink',
      'rawXml',
    ]);
    expect(item(paragraphAt(design.body, 2).content, 2, 'hyperlink').hyperlink.extraAttrs).toBe(
      'w:tooltip="例" w:history="1"'
    );
    expect(design.body.map((b) => b.type)).toEqual([
      'paragraph',
      'paragraph',
      'paragraph',
      'rawXml',
      'rawXml',
      'table',
    ]);
    const rows = block(design.body, 5, 'table').table.rows;
    expect(rows.map((r) => r.type ?? 'row')).toEqual(['rawXml', 'row', 'rawXml']);
    const row = plainRow(rows[1]);
    expect(row.tblPrExXml).toBe(TBL_PR_EX);
    expect(row.cells.map((c) => c.type ?? 'cell')).toEqual(['rawXml', 'cell', 'rawXml']);
    expect(docxTableRows(rows)).toHaveLength(1);
    expect(docxRowCells(row.cells)).toHaveLength(1);
  });

  it('carries the parts verbatim markup references, with their rIds and content types', () => {
    const zip = new AdmZip(out());
    for (const media of ['image1.png', 'image2.png', 'image3.png', 'image4.png']) {
      expect(zip.getEntry(`word/media/${media}`)?.getData().equals(PNG)).toBe(true);
    }
    // Parts nothing references are carried too (generic pass-through).
    expect(zip.getEntry('word/media/unused.png')?.getData().equals(PNG)).toBe(true);
    expect(zip.getEntry('word/embeddings/oleObject1.bin')?.getData().equals(OLE_BIN)).toBe(true);
    expect(roundTrip.get('word/chunk.html')).toBe(CHUNK_HTML);
    expect(roundTrip.get('word/_rels/header1.xml.rels')).toContain(
      REL('rIdH1', 'image', 'media/image4.png')
    );

    const rels = must(roundTrip.get('word/_rels/document.xml.rels'), 'document rels');
    for (const rel of [
      REL('rId1', 'image', 'media/image1.png'),
      REL('rId2', 'oleObject', 'embeddings/oleObject1.bin'),
      REL('rIdTxImg', 'image', 'media/image3.png'),
      REL('rIdChunk', 'aFChunk', 'chunk.html'),
    ]) {
      expect(rels).toContain(rel);
    }
    // Generated rels are numbered around the preserved source rIds.
    const ids = [...rels.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);

    const types = must(roundTrip.get('[Content_Types].xml'), 'content types');
    expect(types).toContain(
      '<Override PartName="/word/embeddings/oleObject1.bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/>'
    );
    expect(types).toContain('<Override PartName="/word/chunk.html" ContentType="text/html"/>');
  });

  it('reads textbox, ruby and field text once, with picture markers', () => {
    const md = docxToMarkdown(design);
    expect(md.match(/VML枠内/g)).toHaveLength(1);
    expect(md.match(/図形枠内/g)).toHaveLength(1);
    expect(md).toContain('_[image: media/image1.png]_');
    expect(md).toContain('_[image: media/image3.png]_');
    expect(md).toContain('_[image: media/image2.png]_');
    expect(md).toContain('甲');
    expect(md).not.toContain('こう');
    expect(md).toContain('7RTLリンク$x=1$');
    expect(md).toContain('$y=2$');
  });

  it('keeps verbatim children and markers when the text around them is edited', async () => {
    const edited = structuredClone(design);
    const run = item(paragraphAt(edited.body, 1).content, 1, 'run').run;
    const text = run.content[1];
    if (text.type !== 'text') throw new Error('expected text');
    text.text = '左';
    const row = plainRow(block(edited.body, 5, 'table').table.rows[1]);
    runAt(paragraphAt(plainCell(row.cells[1]).content, 0)).content = [
      { type: 'text', text: '編集セル' },
    ];
    const editedPath = path.join(tmpDir, 'objects-edited.docx');
    await generateNativeDocx(edited, editedPath);
    const editedDoc = unpreserved(
      must(partsOf(editedPath).get('word/document.xml'), 'document.xml')
    );
    expect(editedDoc).toContain(
      unpreserved(RUN_CHILDREN.replace('<w:t>右</w:t>', '<w:t>左</w:t>'))
    );
    expect(editedDoc).toContain(
      unpreserved(MARKED_TABLE.replace('<w:t>行セル</w:t>', '<w:t>編集セル</w:t>'))
    );
    expect(editedDoc).toContain(VML_TEXTBOX + ALT_TEXTBOX);
  });
});

// Editable text frames, hyperlinks with rich content, verbatim blocks in cells.
const RICH_LINK =
  `<w:hyperlink r:id="rIdLink" w:tooltip="詳細"><w:ins w:id="97" ${REV}><w:r><w:t>新リンク</w:t></w:r></w:ins>` +
  '<w:fldSimple w:instr=" PAGE "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:hyperlink>';
const CELL_ALT_BLOCK =
  '<mc:AlternateContent><mc:Choice Requires="w14"><w:p><w:r><w:t>セル代替</w:t></w:r></w:p></mc:Choice>' +
  '<mc:Fallback><w:p><w:r><w:t>セル旧版</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>';
const TEXT_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<w:document xmlns:w="${W}" xmlns:r="${R}"` +
  ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
  ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
  ` xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"${VML_NS}><w:body>` +
  `<w:p>${VML_TEXTBOX}${ALT_TEXTBOX}</w:p>` +
  `<w:p>${RICH_LINK}</w:p>` +
  '<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>' +
  `<w:tr><w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${CELL_ALT_BLOCK}<w:p><w:r><w:t>見出し</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>';

function textboxAt(design: DocxDesignProtocol): Extract<DocxRunContent, { type: 'textbox' }> {
  const c = runAt(paragraphAt(design.body, 0), 1).content[0];
  if (c?.type !== 'textbox') throw new Error(`expected a textbox, got ${c?.type}`);
  return c;
}

function setText(blocks: DocxBlockContent[], from: string, to: string): void {
  for (const p of blocks) {
    if (p.type !== 'paragraph') continue;
    for (const run of docxParagraphRuns(p.paragraph.content)) {
      for (const c of run.content) if (c.type === 'text' && c.text === from) c.text = to;
    }
  }
}

describe('Native DOCX Engine — editable text frames and hyperlink content', () => {
  let tmpDir: string;
  let design: DocxDesignProtocol;
  const write = async (d: DocxDesignProtocol, name: string) => {
    const out = path.join(tmpDir, name);
    await generateNativeDocx(d, out);
    return must(partsOf(out).get('word/document.xml'), 'document.xml');
  };

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-frames-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'frames.docx');
    buildSourceDocx(source, TEXT_XML, {
      rels: OBJECTS_RELS,
      files: { 'word/media/image1.png': PNG, 'word/media/image3.png': PNG },
    });
    design = await distillDocxDesign(source, { embedImages: true });
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes untouched text frames back byte for byte', async () => {
    const doc = await write(structuredClone(design), 'frames-roundtrip.docx');
    expect(doc).toContain(`<w:p>${VML_TEXTBOX}${ALT_TEXTBOX}</w:p>`);
  });

  it('models text frames as editable blocks, fallback copies mirroring the chosen frame', () => {
    const shape = textboxAt(design);
    expect(shape.shapeXml).toHaveLength(3);
    expect(shape.textboxes.map((t) => [t.fallback ?? false, t.mirrorOf])).toEqual([
      [false, undefined],
      [true, 0],
    ]);
    expect(shape.textboxes[0].content.map((b) => b.type)).toEqual(['paragraph']);
    // The picture inside the DrawingML frame is a structured, embedded drawing.
    const drawing = docxParagraphRuns(paragraphAt(shape.textboxes[0].content, 0).content)
      .flatMap((r) => r.content)
      .find((c) => c.type === 'drawing');
    expect(drawing?.type === 'drawing' && drawing.drawing.imageData).toBe(PNG.toString('base64'));
  });

  it('rewrites Choice and Fallback from the edited frame, keeps the rest verbatim', async () => {
    const edited = structuredClone(design);
    const shape = textboxAt(edited);
    setText(shape.textboxes[0].content, '図形枠内', '図形改訂');
    const vml = runAt(paragraphAt(edited.body, 0), 0).content[0];
    if (vml?.type !== 'textbox') throw new Error('expected the VML frame');
    setText(vml.textboxes[0].content, 'VML枠内', 'VML改訂');
    const doc = unpreserved(await write(edited, 'frames-edited.docx'));
    const choice = doc.slice(doc.indexOf('<mc:Choice'), doc.indexOf('</mc:Choice>'));
    const fallback = doc.slice(doc.indexOf('<mc:Fallback>'), doc.indexOf('</mc:Fallback>'));
    expect(choice).toContain('<w:t>図形改訂</w:t>');
    expect(fallback).toContain('<w:t>図形改訂</w:t>');
    expect(doc).not.toContain('図形枠内');
    expect(doc).toContain('<w:t>VML改訂</w:t>');
    // Shape XML around the frames is untouched.
    expect(doc).toContain(
      '<mc:Fallback><w:pict><v:shape id="box" style="width:100pt;height:50pt"><v:textbox><w:txbxContent>'
    );
    expect(doc).toContain('<v:imagedata r:id="rId1" o:title=""/>');
    const md = docxToMarkdown(edited);
    expect(md.match(/図形改訂/g)).toHaveLength(1);
  });

  it('keeps every kind of hyperlink content editable, with its attributes', async () => {
    const link = item(paragraphAt(design.body, 1).content, 0, 'hyperlink').hyperlink;
    expect(link.extraAttrs).toBe('w:tooltip="詳細"');
    const content = must(link.content, 'hyperlink content');
    expect(content.map((c) => c.type)).toEqual(['ins', 'fldSimple']);
    expect(unpreserved(await write(structuredClone(design), 'link-roundtrip.docx'))).toContain(
      `<w:p>${RICH_LINK}</w:p>`
    );

    const edited = structuredClone(design);
    const ins = must(
      item(paragraphAt(edited.body, 1).content, 0, 'hyperlink').hyperlink.content,
      'c'
    )[0];
    if (ins?.type !== 'ins') throw new Error('expected ins');
    runAt({ content: ins.content }).content = [{ type: 'text', text: '改訂リンク' }];
    expect(unpreserved(await write(edited, 'link-edited.docx'))).toContain(
      `<w:p>${RICH_LINK.replace('新リンク', '改訂リンク')}</w:p>`
    );
    expect(docxToMarkdown(design)).toContain('新リンク9');
  });

  it('reads verbatim blocks in table cells like the body', () => {
    const md = docxToMarkdown(design);
    expect(md).toContain('| セル代替 見出し |');
    expect(md).not.toContain('セル旧版');
  });

  it('drops nested AlternateContent fallbacks from verbatim text', () => {
    const nested =
      '<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>A</w:t></w:r></w:p></mc:Choice><mc:Fallback>' +
      '<mc:AlternateContent><mc:Choice/><mc:Fallback><w:p><w:r><w:t>X</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>' +
      '<w:p><w:r><w:t>Y</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>';
    expect(scrapeVerbatimText(nested)).toBe('A');
    expect(removeDocxElements(nested, ['mc:Fallback'])).toBe(
      '<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>A</w:t></w:r></w:p></mc:Choice></mc:AlternateContent>'
    );
  });
});

// Package parts the body does not reference.
const CORE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"' +
  ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
  '<dc:title>旧題</dc:title><dc:creator>作成者</dc:creator><cp:keywords>契約</cp:keywords></cp:coreProperties>';
const APP_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Office Word</Application><Company>甲社</Company></Properties>';
const CUSTOM_PROPS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>';
const PLAIN_XML = (root: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><${root} xmlns:w="${W}"/>`;
const COMMENTS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${W}">` +
  '<w:comment w:id="81" w:author="Reviewer"><w:p><w:r><w:t>確認</w:t></w:r></w:p></w:comment></w:comments>';
const W15_REL = 'http://schemas.microsoft.com/office/2011/relationships/commentsExtended';
const PARTS_XML =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
  '<w:p><w:commentRangeStart w:id="81"/><w:r><w:t>本文</w:t></w:r><w:commentRangeEnd w:id="81"/><w:r><w:commentReference w:id="81"/></w:r></w:p>' +
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>';
const PKG_RELS =
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  `<Relationship Id="rId3" Type="${R}/extended-properties" Target="docProps/app.xml"/>` +
  `<Relationship Id="rId4" Type="${R}/custom-properties" Target="docProps/custom.xml"/>`;
const PARTS_RELS =
  REL('rId5', 'webSettings', 'webSettings.xml') +
  REL('rId6', 'glossaryDocument', 'glossary/document.xml') +
  REL('rId7', 'customXml', '../customXml/item1.xml') +
  REL('rId8', 'comments', 'comments.xml') +
  `<Relationship Id="rId9" Type="${W15_REL}" Target="commentsExtended.xml"/>` +
  REL('rId10', 'vbaProject', 'vbaProject.bin');
const PARTS_CONTENT_TYPES =
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
  '<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>' +
  '<Override PartName="/word/webSettings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.webSettings+xml"/>' +
  '<Override PartName="/word/glossary/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.glossary+xml"/>' +
  '<Override PartName="/word/glossary/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/customXml/itemProps1.xml" ContentType="application/vnd.openxmlformats-officedocument.customXmlProperties+xml"/>' +
  '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>' +
  '<Override PartName="/word/commentsExtended.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.commentsExtended+xml"/>';
const RELS_XML = (rels: string) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`;

describe('Native DOCX Engine — package parts the body does not reference', () => {
  const utf16Xml = Buffer.from(
    '\ufeff<?xml version="1.0" encoding="UTF-16"?><root>日本語</root>',
    'utf16le'
  );
  let tmpDir: string;
  let parts: Map<string, string>;
  let outPath: string;

  beforeAll(async () => {
    tmpDir = pathResolver.sharedTmp(`docx-fidelity-parts-${randomUUID()}`);
    safeMkdir(tmpDir, { recursive: true });
    const source = path.join(tmpDir, 'parts.docx');
    buildSourceDocx(source, PARTS_XML, {
      rels: PARTS_RELS,
      packageRels: PKG_RELS,
      contentTypes: PARTS_CONTENT_TYPES,
      files: {
        'docProps/core.xml': Buffer.from(CORE_XML),
        'docProps/app.xml': Buffer.from(APP_XML),
        'docProps/custom.xml': Buffer.from(CUSTOM_PROPS_XML),
        'word/webSettings.xml': Buffer.from(PLAIN_XML('w:webSettings')),
        'word/glossary/document.xml': Buffer.from(PLAIN_XML('w:glossaryDocument')),
        'word/glossary/styles.xml': Buffer.from(PLAIN_XML('w:styles')),
        'word/glossary/_rels/document.xml.rels': Buffer.from(
          RELS_XML(REL('rId1', 'styles', 'styles.xml'))
        ),
        'customXml/item1.xml': Buffer.from('<?xml version="1.0"?><root/>'),
        'customXml/itemProps1.xml': Buffer.from(
          '<?xml version="1.0"?><ds:datastoreItem xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml" ds:itemID="{1}"/>'
        ),
        'customXml/_rels/item1.xml.rels': Buffer.from(
          RELS_XML(REL('rId1', 'customXmlProps', 'itemProps1.xml'))
        ),
        'word/comments.xml': Buffer.from(COMMENTS_XML),
        'word/commentsExtended.xml': Buffer.from(PLAIN_XML('w15:commentsEx')),
        'word/vbaProject.bin': Buffer.from('VBA'),
        'customXml/item2.xml': utf16Xml,
        'word/diagrams/data1.xml': Buffer.from(
          '<dgm:dataModel><a:t>Diagram label</a:t></dgm:dataModel>'
        ),
      },
    });
    const design = await distillDocxDesign(source);
    design.source = { ...design.source, title: '新題' };
    outPath = path.join(tmpDir, 'parts-roundtrip.docx');
    await generateNativeDocx(design, outPath);
    parts = partsOf(outPath);
  });

  afterAll(() => {
    safeRmSync(tmpDir, { recursive: true, force: true });
  });

  it('carries every part the writer does not produce, except macros', () => {
    expect(parts.get('word/webSettings.xml')).toBe(PLAIN_XML('w:webSettings'));
    expect(parts.get('word/glossary/document.xml')).toBe(PLAIN_XML('w:glossaryDocument'));
    expect(parts.get('word/glossary/styles.xml')).toBe(PLAIN_XML('w:styles'));
    expect(parts.get('word/glossary/_rels/document.xml.rels')).toContain('Target="styles.xml"');
    expect(parts.get('customXml/itemProps1.xml')).toContain('ds:itemID="{1}"');
    expect(parts.get('customXml/_rels/item1.xml.rels')).toContain('itemProps1.xml');
    expect(parts.get('word/commentsExtended.xml')).toBe(PLAIN_XML('w15:commentsEx'));
    expect(parts.get('docProps/custom.xml')).toBe(CUSTOM_PROPS_XML);
    expect(parts.has('word/vbaProject.bin')).toBe(false);
  });

  it('preserves the original bytes of a UTF-16 custom XML part', () => {
    expect(new AdmZip(outPath).getEntry('customXml/item2.xml')?.getData()).toEqual(utf16Xml);
  });

  it('projects diagram labels without carrying unrelated payloads for text reads', async () => {
    const design = await distillDocxDesign(path.join(tmpDir, 'parts.docx'), {
      packagePayloads: 'text',
    });
    expect(design.passthroughParts?.map((part) => part.path)).toEqual(['word/diagrams/data1.xml']);
    expect(docxToMarkdown(design)).toContain('Diagram label');
  });

  it('keeps comments in step with the references kept in the body', () => {
    expect(parts.get('word/comments.xml')).toBe(COMMENTS_XML);
    expect(parts.get('word/document.xml')).toContain('<w:commentReference w:id="81"/>');
  });

  it('keeps document and package relationships with their full types and ids', () => {
    const rels = must(parts.get('word/_rels/document.xml.rels'), 'document rels');
    expect(rels).toContain(REL('rId5', 'webSettings', 'webSettings.xml'));
    expect(rels).toContain(REL('rId6', 'glossaryDocument', 'glossary/document.xml'));
    expect(rels).toContain(REL('rId7', 'customXml', '../customXml/item1.xml'));
    expect(rels).toContain(
      `<Relationship Id="rId9" Type="${W15_REL}" Target="commentsExtended.xml"/>`
    );
    expect(rels).not.toContain('vbaProject');
    const ids = [...rels.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);

    const pkg = must(parts.get('_rels/.rels'), 'package rels');
    expect(pkg).toContain(
      `<Relationship Id="rId4" Type="${R}/custom-properties" Target="docProps/custom.xml"/>`
    );
    expect(pkg).toContain(`Type="${R}/officeDocument" Target="word/document.xml"`);
    const pkgIds = [...pkg.matchAll(/Id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(pkgIds).size).toBe(pkgIds.length);
    expect(pkgIds).toHaveLength(4);
  });

  it('merges the caller title into the source document properties', () => {
    expect(parts.get('docProps/core.xml')).toBe(CORE_XML.replace('旧題', '新題'));
    expect(parts.get('docProps/app.xml')).toBe(APP_XML);
  });

  it('declares each carried part once, with its source content type', () => {
    const types = must(parts.get('[Content_Types].xml'), 'content types');
    for (const part of ['/docProps/core.xml', '/docProps/app.xml', '/word/comments.xml']) {
      expect(types.split(`PartName="${part}"`)).toHaveLength(2);
    }
    expect(types).toContain(
      '<Override PartName="/word/webSettings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.webSettings+xml"/>'
    );
    expect(types).toContain(
      '<Override PartName="/word/glossary/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.glossary+xml"/>'
    );
    expect(types).toContain(
      '<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/>'
    );
  });
});

it('recognizes XML element boundaries around quoted attributes and comments', () => {
  const wrapper = '<w:customXml w:element="a >/ b"><w:p/></w:customXml>';
  const xml = `<!-- <w:p> -->${wrapper}<![CDATA[<w:p>]]><w:p/>`;
  expect(listDocxChildElements(xml)).toEqual([
    { name: 'w:customXml', xml: wrapper },
    { name: 'w:p', xml: '<w:p/>' },
  ]);
  expect(docxElementInner(wrapper)).toBe('<w:p/>');
});
