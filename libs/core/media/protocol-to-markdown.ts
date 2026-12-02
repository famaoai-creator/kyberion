/**
 * Protocol-to-Markdown converter
 * Converts DesignProtocol objects into concise, LLM-friendly Markdown.
 * Strips aesthetic/design details and preserves only content structure.
 */

import type {
  PdfDesignProtocol,
  PdfLayoutElement,
  PdfOutlineItem,
  PdfPage,
} from '../contracts/pdf-protocol.js';
import type {
  DocxDesignProtocol,
  DocxBlockContent,
  DocxParagraph,
  DocxRun,
  DocxTable,
  DocxTableRow,
} from '../contracts/docx-protocol.js';
import {
  docxHyperlinkContent,
  docxRowCells,
  docxTableRows,
  isDocxRemovedRevision,
} from '../contracts/docx-protocol.js';
import type {
  XlsxDesignProtocol,
  XlsxWorksheet,
  XlsxCell,
  XlsxCellStyle,
} from '../contracts/xlsx-protocol.js';
import { formatXlsxNumber } from './xlsx-number-format.js';
import {
  scrapeDiagramText,
  scrapeOmmlText,
  scrapeVerbatimImageRIds,
  scrapeVerbatimText,
} from './docx-xml.js';
import type { PptxDesignProtocol, PptxSlide, PptxElement } from '../contracts/pptx-protocol.js';

// ─── Public API ──────────────────────────────────────────────

/**
 * Convert any DesignProtocol to LLM-friendly Markdown.
 * Auto-detects the protocol type from its shape, so a value read back from a
 * pipeline context can be passed as is; anything else reads as an unknown format.
 */
export function protocolToMarkdown(protocol: unknown): string {
  if (isPdf(protocol)) return pdfToMarkdown(protocol);
  if (isDocx(protocol)) return docxToMarkdown(protocol);
  if (isXlsx(protocol)) return xlsxToMarkdown(protocol);
  if (isPptx(protocol)) return pptxToMarkdown(protocol);
  return '(Unknown protocol format)';
}

export function pdfToMarkdown(protocol: PdfDesignProtocol): string {
  const lines: string[] = [];

  // Metadata header
  const meta = protocol.metadata;
  if (meta) {
    if (meta.title) lines.push(`# ${meta.title}`, '');
    const attrs: string[] = [];
    if (meta.author) attrs.push(`Author: ${meta.author}`);
    if (meta.pageCount) attrs.push(`Pages: ${meta.pageCount}`);
    if (meta.creationDate) attrs.push(`Created: ${meta.creationDate}`);
    if (attrs.length) lines.push(attrs.join(' | '), '');
  }

  // Outlines as TOC
  if (protocol.outlines?.length) {
    lines.push('## Table of Contents', '');
    for (const item of protocol.outlines) {
      renderOutline(item, 0, lines);
    }
    lines.push('');
  }

  // Page content
  const pages = protocol.content?.pages ?? [];
  for (const page of pages) {
    if (pages.length > 1) {
      lines.push(`---`, `<!-- Page ${page.pageNumber} -->`, '');
    }
    const tableMarkdown = extractTablesFromPage(page);
    if (tableMarkdown) {
      lines.push(tableMarkdown, '');
    } else if (page.text.trim()) {
      lines.push(page.text.trim(), '');
    }
    const ocrTexts = (page.imageOcr ?? []).map((ocr) => ocr.text.trim()).filter(Boolean);
    if (ocrTexts.length) {
      lines.push('Image text (OCR — unverified):', '', '```text', ...ocrTexts, '```', '');
    }
    if (page.imageOcrSkipped?.length) {
      lines.push(`_Unreadable images: ${page.imageOcrSkipped.length}_`, '');
    }
    // Links from annotations
    const links = (page.annotations ?? []).filter((a) => a.type === 'Link' && 'uri' in a && a.uri);
    if (links.length) {
      for (const link of links) {
        if ('uri' in link && link.uri) {
          lines.push(`- Link: ${link.uri}`);
        }
      }
      lines.push('');
    }
  }

  // AcroForm fields summary
  if (protocol.acroForm?.fields?.length) {
    lines.push('## Form Fields', '');
    lines.push('| Field | Type | Value |', '|---|---|---|');
    for (const f of protocol.acroForm.fields) {
      const val = f.value ?? f.defaultValue ?? '';
      lines.push(`| ${f.name} | ${f.type} | ${val} |`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export function docxToMarkdown(protocol: DocxDesignProtocol): string {
  const lines: string[] = [];

  // Title from source or first heading
  if (protocol.source?.title) {
    lines.push(`# ${protocol.source.title}`, '');
  }

  // Walk block content
  for (const block of protocol.body) {
    renderDocxBlock(block, lines, protocol);
  }

  // SmartArt / diagram text from passthrough diagram data parts
  const diagramBullets = collectDiagramMarkdown(protocol);
  if (diagramBullets.length > 0) {
    lines.push('', '## SmartArt', '');
    for (const bullet of diagramBullets) lines.push(`- ${bullet}`);
  }

  return lines.join('\n').trim();
}

export function xlsxToMarkdown(protocol: XlsxDesignProtocol): string {
  const lines: string[] = [];
  const date1904 = !!protocol.workbookProperties?.date1904;

  for (const sheet of protocol.sheets) {
    if (sheet.state === 'hidden' || sheet.state === 'veryHidden') continue;
    if (protocol.sheets.length > 1) {
      lines.push(`## ${sheet.name}`, '');
    }
    renderXlsxSheet(sheet, protocol.sharedStrings, lines, protocol.styles?.cellXfs ?? [], date1904);

    const drawingTexts = (sheet.drawing?.elements ?? [])
      .map((el) => el.text?.trim())
      .filter((t): t is string => !!t);
    if (drawingTexts.length > 0) {
      lines.push('', '### Drawing text', '');
      for (const t of drawingTexts) lines.push(`- ${t}`);
    }

    if (sheet.hyperlinks?.length) {
      lines.push('', '### Links', '');
      for (const link of sheet.hyperlinks) {
        const label = link.tooltip || link.ref;
        lines.push(`- [${label}](${link.target})`);
      }
    }

    if (sheet.comments?.length) {
      lines.push('', '### Comments', '');
      for (const c of sheet.comments) {
        const who = c.author ? ` (${c.author})` : '';
        lines.push(`- ${c.ref}${who}: ${c.text}`);
      }
    }

    lines.push('');
  }

  return lines.join('\n').trim();
}

export function pptxToMarkdown(protocol: PptxDesignProtocol): string {
  const lines: string[] = [];

  for (let i = 0; i < protocol.slides.length; i++) {
    const slide = protocol.slides[i];
    lines.push(`## Slide ${i + 1}`, '');
    renderPptxSlide(slide, lines);
    lines.push('');
  }

  return lines.join('\n').trim();
}

// ─── Type Guards ────────────────────────────────────────────

function isPdf(p: unknown): p is PdfDesignProtocol {
  return (
    p != null &&
    typeof p === 'object' &&
    'content' in p &&
    'source' in p &&
    typeof (p as PdfDesignProtocol).source?.format === 'string'
  );
}

function isDocx(p: unknown): p is DocxDesignProtocol {
  return (
    p != null &&
    typeof p === 'object' &&
    'body' in p &&
    'styles' in p &&
    Array.isArray((p as DocxDesignProtocol).body)
  );
}

function isXlsx(p: unknown): p is XlsxDesignProtocol {
  return (
    p != null &&
    typeof p === 'object' &&
    'sheets' in p &&
    'sharedStrings' in p &&
    Array.isArray((p as XlsxDesignProtocol).sheets)
  );
}

function isPptx(p: unknown): p is PptxDesignProtocol {
  return (
    p != null &&
    typeof p === 'object' &&
    'slides' in p &&
    'canvas' in p &&
    Array.isArray((p as PptxDesignProtocol).slides)
  );
}

// ─── PDF Helpers ────────────────────────────────────────────

function renderOutline(
  item: { title: string; children?: PdfOutlineItem[] },
  depth: number,
  lines: string[]
) {
  lines.push(`${'  '.repeat(depth)}- ${item.title}`);
  if (item.children) {
    for (const child of item.children) {
      renderOutline(child, depth + 1, lines);
    }
  }
}

/**
 * Attempt to reconstruct Markdown tables from PDF layout elements.
 * Groups text elements by Y-coordinate (rows) and X-coordinate (columns).
 */
export function extractTablesFromPage(page: PdfPage): string | null {
  const elements = (page.elements ?? []).filter((e) => e.type === 'text' && e.text?.trim());
  if (elements.length < 4) return null; // Need enough elements to form a table

  // Cluster by Y position (rows) with tolerance
  const Y_TOLERANCE = 5;
  const rows = clusterByAxis(elements, 'y', Y_TOLERANCE);
  if (rows.length < 2) return null;

  // Check if rows have consistent column count (table signature)
  const colCounts = rows.map((r) => r.length);
  const medianCols = colCounts.sort((a, b) => a - b)[Math.floor(colCounts.length / 2)];
  if (medianCols < 2) return null;

  // Check that at least 60% of rows have the median column count (±1)
  const consistentRows = colCounts.filter((c) => Math.abs(c - medianCols) <= 1).length;
  if (consistentRows / rows.length < 0.6) return null;

  // Build Markdown table
  const lines: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i].sort((a, b) => a.x - b.x).map((e) => (e.text ?? '').trim());
    lines.push(`| ${cells.map(markdownTableCell).join(' | ')} |`);
    if (i === 0) {
      lines.push(`|${cells.map(() => '---').join('|')}|`);
    }
  }

  // Also include any remaining non-table text
  const tableElementSet = new Set(rows.flat());
  const remaining = elements.filter((e) => !tableElementSet.has(e));
  const extraText = remaining
    .map((e) => (e.text ?? '').trim())
    .filter(Boolean)
    .join('\n');

  return lines.join('\n') + (extraText ? '\n\n' + extraText : '');
}

function markdownTableCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

function clusterByAxis(
  elements: PdfLayoutElement[],
  axis: 'x' | 'y',
  tolerance: number
): PdfLayoutElement[][] {
  const sorted = [...elements].sort((a, b) => a[axis] - b[axis]);
  const clusters: PdfLayoutElement[][] = [];
  let current: PdfLayoutElement[] = [sorted[0]];
  let anchor = sorted[0][axis];

  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(sorted[i][axis] - anchor) <= tolerance) {
      current.push(sorted[i]);
    } else {
      clusters.push(current);
      current = [sorted[i]];
      anchor = sorted[i][axis];
    }
  }
  clusters.push(current);
  return clusters;
}

// ─── DOCX Helpers ───────────────────────────────────────────

function renderDocxBlock(block: DocxBlockContent, lines: string[], protocol: DocxDesignProtocol) {
  switch (block.type) {
    case 'paragraph':
      renderDocxParagraph(block.paragraph, lines, protocol);
      return;
    case 'table':
      renderDocxTable(block.table, lines, protocol);
      return;
    case 'sdt':
    case 'customXml':
    case 'ins':
    case 'moveTo':
      for (const child of block.content) renderDocxBlock(child, lines, protocol);
      return;
    case 'del':
    case 'moveFrom':
      // Deleted / moved-away blocks are not live text.
      return;
    case 'rawXml': {
      // Display OMML (`m:oMathPara`) as math; other verbatim blocks
      // (`mc:AlternateContent`, `w:altChunk`, …) as their pictures and live text.
      const text = verbatimXmlText(block.xml, protocol);
      if (text) lines.push(text, '');
      return;
    }
  }
}

function renderDocxParagraph(para: DocxParagraph, lines: string[], protocol: DocxDesignProtocol) {
  const text = extractDocxParagraphText(para, protocol);
  if (!text.trim()) {
    lines.push('');
    return;
  }

  // Detect heading level from style or outlineLevel
  const headingLevel = detectHeadingLevel(para, protocol);
  if (headingLevel > 0 && headingLevel <= 6) {
    lines.push(`${'#'.repeat(headingLevel)} ${text}`, '');
    return;
  }

  // Detect list items
  if (para.pPr?.numPr) {
    const level = para.pPr.numPr.ilvl ?? 0;
    const numDef = findNumberingDef(para.pPr.numPr.numId, para.pPr.numPr.ilvl, protocol);
    const isBullet = !numDef || numDef === 'bullet';
    const prefix = isBullet ? '-' : `1.`;
    lines.push(`${'  '.repeat(level)}${prefix} ${text}`);
    return;
  }

  lines.push(text, '');
}

function extractDocxParagraphText(para: DocxParagraph, protocol?: DocxDesignProtocol): string {
  const parts: string[] = [];
  for (const item of para.content) {
    if ('content' in item) {
      // Wrapped runs (insertions, moves to, content controls, custom markup) are live
      // text; deleted and moved-from runs are not.
      if (!isDocxRemovedRevision(item.type))
        parts.push(extractDocxParagraphText({ content: item.content }, protocol));
    } else if (item.type === 'run') {
      parts.push(extractDocxRunText(item.run, protocol));
    } else if (item.type === 'hyperlink') {
      const linkText = extractDocxParagraphText(
        { content: docxHyperlinkContent(item.hyperlink) },
        protocol
      );
      if (linkText) parts.push(linkText);
    } else if (item.type === 'rawXml') {
      parts.push(verbatimXmlText(item.xml, protocol));
    }
  }
  return parts.join('');
}

/** Pull SmartArt node labels from passthrough `word/diagrams/data*.xml`. */
function collectDiagramMarkdown(protocol: DocxDesignProtocol): string[] {
  const out: string[] = [];
  for (const part of protocol.passthroughParts || []) {
    if (!/^word\/diagrams\/data/i.test(part.path)) continue;
    out.push(...scrapeDiagramText(part.content));
  }
  return out;
}

/**
 * Marker for an embedded picture: `_[image: media/image3.png]_`. Readers that
 * OCR images (ingest --ocr) replace the marker with the recognized text; the
 * image bytes themselves never enter the markdown.
 */
export const DOCX_IMAGE_MARKER = /_\[image: ([^\]]+)\]_/g;

/**
 * Visible content of markup kept verbatim: OMML as `$math$`; otherwise picture
 * markers for referenced images followed by the live text (textboxes, ruby base).
 */
function verbatimXmlText(xml: string, protocol?: DocxDesignProtocol): string {
  if (/<m:oMath\b/.test(xml)) {
    const math = scrapeOmmlText(xml);
    return math ? `$${math}$` : '';
  }
  const markers = scrapeVerbatimImageRIds(xml).map((imageRId) =>
    docxDrawingMarker({ imageRId }, protocol)
  );
  return [...markers, scrapeVerbatimText(xml)].filter(Boolean).join(' ');
}

function docxDrawingMarker(
  drawing: { imageRId?: string; name?: string },
  protocol?: DocxDesignProtocol
): string {
  const target = drawing.imageRId
    ? protocol?.relationships?.find((rel) => rel.id === drawing.imageRId)?.target
    : undefined;
  return `_[image: ${target || drawing.name || 'embedded'}]_`;
}

function extractDocxRunText(run: DocxRun, protocol?: DocxDesignProtocol): string {
  const parts: string[] = [];
  for (const c of run.content) {
    switch (c.type) {
      case 'text':
        parts.push(c.text);
        break;
      case 'tab':
        parts.push('\t');
        break;
      case 'cr':
        parts.push('\n');
        break;
      case 'softHyphen':
        parts.push('­');
        break;
      case 'noBreakHyphen':
        parts.push('‑');
        break;
      case 'sym':
        // Surface as a Unicode char when the code point is valid.
        try {
          const cp = Number.parseInt(c.char, 16);
          if (Number.isFinite(cp) && cp >= 0x20) parts.push(String.fromCodePoint(cp));
        } catch {
          /* ignore bad sym */
        }
        break;
      case 'break':
        // <w:br/> without a type is an ordinary line break (textWrapping is
        // the default per ECMA-376); page/column breaks carry no text.
        if (!c.breakType || c.breakType === 'textWrapping') parts.push('\n');
        break;
      case 'drawing':
        if (c.drawing?.imageRId || c.drawing?.imageData) {
          parts.push(docxDrawingMarker(c.drawing, protocol));
        }
        break;
      case 'textbox':
        // Text frames of a shape; fallback copies are not read twice.
        for (const textbox of c.textboxes) {
          if (textbox.fallback) continue;
          const text = docxBlocksText(textbox.content, protocol, true).filter(Boolean).join(' ');
          if (text) parts.push(text);
        }
        break;
      case 'rawXml':
        // VML / AlternateContent textboxes and pictures, ruby, OLE previews, …
        parts.push(verbatimXmlText(c.xml, protocol));
        break;
      default:
        // field codes and deleted text carry no live text
        break;
    }
  }
  let text = parts.join('');
  // Apply inline formatting
  if (run.rPr?.bold) text = `**${text}**`;
  if (run.rPr?.italic) text = `*${text}*`;
  if (run.rPr?.strike) text = `~~${text}~~`;
  return text;
}

function detectHeadingLevel(para: DocxParagraph, protocol: DocxDesignProtocol): number {
  // Check outlineLevel
  if (para.pPr?.outlineLevel != null && para.pPr.outlineLevel >= 0) {
    return para.pPr.outlineLevel + 1;
  }
  // Check style name
  const styleId = para.pPr?.pStyle;
  if (styleId) {
    const styleDef = protocol.styles.definitions.find((s) => s.styleId === styleId);
    if (styleDef) {
      const match = styleDef.name.match(/^[Hh]eading\s*(\d)/);
      if (match) return parseInt(match[1], 10);
      // Japanese heading styles
      const jaMatch = styleDef.name.match(/見出し\s*(\d)/);
      if (jaMatch) return parseInt(jaMatch[1], 10);
    }
    // Built-in style ids (Heading1…Heading6) also identify headings when the
    // package carries no styles.xml definition for them.
    const idMatch = styleId.match(/^heading\s*(\d)$/i);
    if (idMatch) return parseInt(idMatch[1], 10);
  }
  return 0;
}

function findNumberingDef(
  numId: number,
  ilvl: number,
  protocol: DocxDesignProtocol
): string | null {
  if (!protocol.numbering) return null;
  const num = protocol.numbering.nums.find((n) => n.numId === numId);
  if (!num) return null;
  const abstractNum = protocol.numbering.abstractNums.find(
    (a) => a.abstractNumId === num.abstractNumId
  );
  if (!abstractNum) return null;
  const level = abstractNum.levels.find((l) => l.ilvl === ilvl);
  return level?.numFmt ?? null;
}

function renderDocxTable(table: DocxTable, lines: string[], protocol: DocxDesignProtocol) {
  const rows = docxTableRows(table.rows);
  if (!rows.length) return;

  const allRows = rows.map((row) => extractDocxTableRowCells(row, protocol));
  const maxCols = Math.max(...allRows.map((r) => r.length));

  for (let i = 0; i < allRows.length; i++) {
    const cells = allRows[i];
    // Pad to maxCols
    while (cells.length < maxCols) cells.push('');
    lines.push(`| ${cells.map(markdownTableCell).join(' | ')} |`);
    if (i === 0) {
      lines.push(`|${cells.map(() => '---').join('|')}|`);
    }
  }
  lines.push('');
}

function extractDocxTableRowCells(row: DocxTableRow, protocol: DocxDesignProtocol): string[] {
  return docxRowCells(row.cells).map((cell) =>
    docxBlocksText(cell.content, protocol, false).join(' ')
  );
}

/**
 * Live text of blocks, one entry per paragraph or verbatim block (`w:altChunk`,
 * `mc:AlternateContent`, …, read as in the body), descending into content
 * controls, custom markup and inserted blocks; deleted blocks are skipped.
 * Nested tables are read only when `tables` is set (a table cell keeps to its own text).
 */
function docxBlocksText(
  blocks: DocxBlockContent[],
  protocol: DocxDesignProtocol | undefined,
  tables: boolean
): string[] {
  return blocks.flatMap((b) => {
    switch (b.type) {
      case 'paragraph':
        return [extractDocxParagraphText(b.paragraph, protocol).trim()];
      case 'rawXml':
        return [verbatimXmlText(b.xml, protocol)];
      case 'table':
        if (!tables) return [];
        return docxTableRows(b.table.rows).flatMap((row) =>
          docxRowCells(row.cells).flatMap((cell) => docxBlocksText(cell.content, protocol, tables))
        );
      default:
        return isDocxRemovedRevision(b.type) ? [] : docxBlocksText(b.content, protocol, tables);
    }
  });
}

// ─── XLSX Helpers ───────────────────────────────────────────

function renderXlsxSheet(
  sheet: XlsxWorksheet,
  sharedStrings: string[],
  lines: string[],
  cellXfs: XlsxCellStyle[] = [],
  date1904 = false
) {
  if (!sheet.rows.length) {
    lines.push('(Empty sheet)');
    return;
  }

  // Determine column range
  let maxCol = 0;
  for (const row of sheet.rows) {
    for (const cell of row.cells) {
      const colIdx = cellRefToColIndex(cell.ref);
      if (colIdx > maxCol) maxCol = colIdx;
    }
  }
  if (maxCol === 0 && sheet.rows[0]?.cells.length === 0) {
    lines.push('(Empty sheet)');
    return;
  }

  const colCount = maxCol + 1;

  // Build rows as string arrays
  const tableRows: string[][] = [];
  for (const row of sheet.rows) {
    if (row.hidden) continue;
    const cells: string[] = new Array(colCount).fill('');
    for (const cell of row.cells) {
      const colIdx = cellRefToColIndex(cell.ref);
      cells[colIdx] = resolveXlsxCellValue(cell, sharedStrings, cellXfs, date1904);
    }
    tableRows.push(cells);
  }

  if (!tableRows.length) return;

  // Render as Markdown table
  for (let i = 0; i < tableRows.length; i++) {
    lines.push(`| ${tableRows[i].map(markdownTableCell).join(' | ')} |`);
    if (i === 0) {
      lines.push(`|${tableRows[i].map(() => '---').join('|')}|`);
    }
  }
}

function resolveXlsxCellValue(
  cell: XlsxCell,
  sharedStrings: string[],
  cellXfs: XlsxCellStyle[] = [],
  date1904 = false
): string {
  if (cell.type === 's' && typeof cell.value === 'number') {
    return sharedStrings[cell.value] ?? '';
  }
  if (cell.richText) {
    return cell.richText.map((r) => r.text).join('');
  }
  // Numbers render as Excel displays them (percent, separators, dates …)
  // rather than as the raw stored double.
  const isNumeric = cell.type === undefined || cell.type === 'n';
  const numeric = typeof cell.value === 'number' ? cell.value : Number(cell.value);
  if (isNumeric && cell.value !== '' && cell.value != null && Number.isFinite(numeric)) {
    const formatCode =
      cell.styleIndex !== undefined ? cellXfs[cell.styleIndex]?.numFmt?.formatCode : undefined;
    return formatXlsxNumber(numeric, formatCode, date1904);
  }
  if (cell.value != null) return String(cell.value);
  return '';
}

function cellRefToColIndex(ref: string): number {
  const match = ref.match(/^([A-Z]+)/);
  if (!match) return 0;
  const letters = match[1];
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1; // 0-based
}

// ─── PPTX Helpers ───────────────────────────────────────────

function renderPptxSlide(slide: PptxSlide, lines: string[]) {
  // Sort elements top-to-bottom, left-to-right
  const sorted = [...slide.elements].sort((a, b) => a.pos.y - b.pos.y || a.pos.x - b.pos.x);

  for (const el of sorted) {
    renderPptxElement(el, lines);
  }
}

function renderPptxElement(el: PptxElement, lines: string[]) {
  const renderers: Record<string, () => void> = {
    text: () => {
      const text = extractPptxElementText(el);
      if (!text.trim()) return;
      // Title placeholders become headings
      if (el.placeholderType === 'title' || el.placeholderType === 'ctrTitle') {
        lines.push(`### ${text.trim()}`, '');
      } else if (el.placeholderType === 'subTitle') {
        lines.push(`*${text.trim()}*`, '');
      } else {
        lines.push(text.trim(), '');
      }
    },
    shape: () => renderers['text']!(),
    table: () => {
      const data = el.tableData ?? el.rows;
      if (!data?.length) return;
      for (let i = 0; i < data.length; i++) {
        const cells = (data[i] as (string | number | boolean | null)[]).map((c) => String(c ?? ''));
        lines.push(`| ${cells.join(' | ')} |`);
        if (i === 0) {
          lines.push(`|${cells.map(() => '---').join('|')}|`);
        }
      }
      lines.push('');
    },
    image: () => {
      const alt = el.altText ?? el.name ?? 'image';
      lines.push(`[Image: ${alt}]`, '');
    },
    chart: () => {
      lines.push(`[Chart: ${el.name ?? 'chart'}]`, '');
    },
    smartart: () => {
      lines.push(`[SmartArt: ${el.name ?? 'diagram'}]`, '');
    },
  };
  renderers[el.type]?.();
}

function extractPptxElementText(el: PptxElement): string {
  if (el.textRuns?.length) {
    return el.textRuns.map((r) => r.text).join('');
  }
  return el.text ?? '';
}
