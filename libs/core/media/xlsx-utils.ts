import * as path from 'path';
import JSZip from 'jszip';
import { safeReadFile } from '../secure-io.js';
import { stripTags } from '../foundation/html-sanitize.js';
import { decodeEntities } from '../foundation/text-escaping.js';
import { nowIso } from '../foundation/time.js';
import { decodeXstring, parseIsoDatetimeToSerial } from './xlsx-xstring.js';
import {
  XlsxDesignProtocol,
  XlsxWorksheet,
  XlsxRow,
  XlsxCell,
  XlsxColumn,
  XlsxFont,
  XlsxFill,
  XlsxBorder,
  XlsxBorderEdge,
  XlsxColor,
  XlsxCellStyle,
  XlsxAlignment,
  XlsxTextRun,
  XlsxPhoneticString,
  XlsxHyperlink,
  XlsxComment,
  XlsxTheme,
  XlsxDefinedName,
  XlsxDrawing,
  XlsxDrawingElement,
  XlsxDrawingAnchor,
  XlsxTable,
  XlsxTableColumn,
} from '../contracts/xlsx-protocol.js';

/**
 * XLSX Utilities v1.0.0 [Native OpenXML Extraction]
 * Distills an XLSX file into the XlsxDesignProtocol ADF.
 * Follows the PPTX pattern: preserve raw XML alongside parsed structures.
 */

// ─── XML Helpers ─────────────────────────────────────────────

function getAttr(xml: string, attr: string): string | undefined {
  // Whole attribute names only: `s` must not match the tail of `spans="1:17"`.
  const re = new RegExp(`(?:^|[\\s<])${attr}="([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

function getTagContent(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}[^<>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

/** Decode XML entities then SpreadsheetML `_xHHHH_` escapes (GridCraft `rich_text`). */
function decodeSheetText(raw: string | undefined): string {
  if (raw === undefined) return '';
  return decodeXstring(decodeEntities(raw));
}

/** Concatenate `<t>` and rich `<r><t>` runs inside an `<si>` / `<is>` item. */
function richTextFromItem(xml: string): string {
  const rTags = getAllTags(xml, 'r');
  if (rTags.length > 0) {
    let plain = '';
    for (const r of rTags) {
      plain += decodeSheetText(getTagContent(r, 't') ?? getTagContent(r, 'x:t'));
    }
    return plain;
  }
  return decodeSheetText(getTagContent(xml, 't') ?? getTagContent(xml, 'x:t'));
}

/** The opening tag of an element (`<c r="A1" t="s">`), so child attributes are not read as its own. */
function openTag(xml: string): string {
  const end = xml.indexOf('>');
  return end >= 0 ? xml.slice(0, end + 1) : xml;
}

function getTagFull(xml: string, tag: string): string | undefined {
  // Handles both self-closing and content tags
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?\\/?>(?:[\\s\\S]*?<\\/${tag}>)?`, 'i');
  const m = xml.match(re);
  return m ? m[0] : undefined;
}

function getAllTags(xml: string, tag: string): string[] {
  // Match both self-closing (<tag ... />) and open-close (<tag ...>...</tag>) forms
  // Using two separate patterns to avoid the self-closing form consuming siblings
  const results: string[] = [];
  const re = new RegExp(
    `<${tag}(?:\\s[^>]*)?\\/>|<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`,
    'gi'
  );
  let match;
  while ((match = re.exec(xml)) !== null) {
    results.push(match[0]);
  }
  return results;
}

function emuToNum(emu: string | undefined): number {
  if (!emu) return 0;
  return parseInt(emu) || 0;
}

// ─── Color Extraction ────────────────────────────────────────

function extractColor(xml: string): XlsxColor | undefined {
  if (!xml) return undefined;
  const rgb = getAttr(xml, 'rgb');
  const theme = getAttr(xml, 'theme');
  const tint = getAttr(xml, 'tint');
  const indexed = getAttr(xml, 'indexed');
  const auto = getAttr(xml, 'auto');

  if (!rgb && !theme && !indexed && !auto) return undefined;

  const color: XlsxColor = {};
  if (rgb) color.rgb = '#' + (rgb.length === 8 ? rgb.substring(2) : rgb);
  if (theme !== undefined) color.theme = parseInt(theme);
  if (tint) color.tint = parseFloat(tint);
  if (indexed !== undefined) color.indexed = parseInt(indexed);
  if (auto === '1' || auto === 'true') color.auto = true;
  return color;
}

// ─── Theme Extraction ────────────────────────────────────────

async function extractThemeAsync(zip: JSZip): Promise<XlsxTheme> {
  const theme: XlsxTheme = { colors: {} };
  const themeFile = zip.file('xl/theme/theme1.xml');
  if (!themeFile) return theme;

  const xml = await themeFile.async('string');
  theme.rawXml = xml;

  const colorTags = [
    'dk1',
    'lt1',
    'dk2',
    'lt2',
    'accent1',
    'accent2',
    'accent3',
    'accent4',
    'accent5',
    'accent6',
    'hlink',
    'folHlink',
  ];
  for (const tag of colorTags) {
    const tagXml = getTagFull(xml, `a:${tag}`);
    if (tagXml) {
      const srgb = getAttr(tagXml, 'lastClr') || getAttr(tagXml, 'val');
      if (srgb) theme.colors[tag] = '#' + srgb;
      const sysClr = getTagFull(tagXml, 'a:sysClr');
      if (sysClr && !theme.colors[tag]) {
        const lastClr = getAttr(sysClr, 'lastClr');
        if (lastClr) theme.colors[tag] = '#' + lastClr;
      }
    }
  }

  // Fonts
  const majorFontXml = getTagFull(xml, 'a:majorFont');
  if (majorFontXml) {
    const latin = getTagFull(majorFontXml, 'a:latin');
    if (latin) theme.majorFont = getAttr(latin, 'typeface');
  }
  const minorFontXml = getTagFull(xml, 'a:minorFont');
  if (minorFontXml) {
    const latin = getTagFull(minorFontXml, 'a:latin');
    if (latin) theme.minorFont = getAttr(latin, 'typeface');
  }

  theme.name = getAttr(xml, 'name') || 'Default';
  return theme;
}

// ─── Shared Strings Extraction ───────────────────────────────

async function extractSharedStrings(zip: JSZip): Promise<{
  plain: string[];
  rich: XlsxTextRun[][];
  phonetic: Array<XlsxPhoneticString | undefined>;
}> {
  const plain: string[] = [];
  const rich: XlsxTextRun[][] = [];
  const phonetic: Array<XlsxPhoneticString | undefined> = [];

  const sstFile = zip.file('xl/sharedStrings.xml');
  if (!sstFile) return { plain, rich, phonetic };

  const xml = await sstFile.async('string');
  const siTags = getAllTags(xml, 'si');

  for (const si of siTags) {
    // Check for rich text runs (`<r><t>`; phonetic `<rPh>` stored separately — GridCraft)
    const rTags = getAllTags(si, 'r');
    if (rTags.length > 0) {
      const runs: XlsxTextRun[] = [];
      let plainText = '';
      for (const r of rTags) {
        const text = decodeSheetText(getTagContent(r, 't') ?? getTagContent(r, 'x:t'));
        plainText += text;

        const run: XlsxTextRun = { text };
        const rPr = getTagFull(r, 'rPr');
        if (rPr) {
          run.font = extractFontFromXml(rPr);
        }
        runs.push(run);
      }
      plain.push(plainText);
      rich.push(runs);
    } else {
      const text = decodeSheetText(getTagContent(si, 't') ?? getTagContent(si, 'x:t'));
      plain.push(text);
      rich.push([{ text }]);
    }
    phonetic.push(extractPhonetic(si));
  }

  return { plain, rich, phonetic };
}

function extractPhonetic(si: string): XlsxPhoneticString | undefined {
  const rPhTags = getAllTags(si, 'rPh');
  if (rPhTags.length === 0) return undefined;
  const runs = rPhTags.map((tag) => ({
    sb: parseInt(getAttr(tag, 'sb') || '0', 10),
    eb: parseInt(getAttr(tag, 'eb') || '0', 10),
    text: decodeSheetText(getTagContent(tag, 't') ?? getTagContent(tag, 'x:t')),
  }));
  const pr = getTagFull(si, 'phoneticPr') || getTagFull(si, 'x:phoneticPr');
  const props = pr
    ? {
        fontId: getAttr(pr, 'fontId') ? parseInt(getAttr(pr, 'fontId')!, 10) : undefined,
        type: getAttr(pr, 'type'),
        alignment: getAttr(pr, 'alignment'),
      }
    : undefined;
  return { runs, props };
}

// ─── Style Extraction ────────────────────────────────────────

function extractFontFromXml(xml: string): XlsxFont {
  const font: XlsxFont = {};
  const sz = getTagFull(xml, 'sz') || getTagFull(xml, 'x:sz');
  if (sz) font.size = parseFloat(getAttr(sz, 'val') || '11');

  const name =
    getTagFull(xml, 'name') ||
    getTagFull(xml, 'rFont') ||
    getTagFull(xml, 'x:name') ||
    getTagFull(xml, 'x:rFont');
  if (name) font.name = getAttr(name, 'val');

  if (
    xml.includes('<b/>') ||
    xml.includes('<b ') ||
    xml.includes('<x:b/>') ||
    xml.includes('<x:b ')
  )
    font.bold = true;
  if (
    xml.includes('<i/>') ||
    xml.includes('<i ') ||
    xml.includes('<x:i/>') ||
    xml.includes('<x:i ')
  )
    font.italic = true;
  if (
    xml.includes('<u/>') ||
    xml.includes('<u ') ||
    xml.includes('<x:u/>') ||
    xml.includes('<x:u ')
  )
    font.underline = true;
  if (xml.includes('<strike/>') || xml.includes('<x:strike/>')) font.strike = true;

  const colorTag = getTagFull(xml, 'color') || getTagFull(xml, 'x:color');
  if (colorTag) font.color = extractColor(colorTag);

  const family = getTagFull(xml, 'family') || getTagFull(xml, 'x:family');
  if (family) font.family = parseInt(getAttr(family, 'val') || '0');

  const scheme = getTagFull(xml, 'scheme') || getTagFull(xml, 'x:scheme');
  if (scheme) font.scheme = getAttr(scheme, 'val');

  return font;
}

function extractFillFromXml(xml: string): XlsxFill {
  const fill: XlsxFill = {};
  const patternFill = getTagFull(xml, 'patternFill') || getTagFull(xml, 'x:patternFill');
  if (patternFill) {
    fill.patternType = getAttr(patternFill, 'patternType');
    const fg = getTagFull(patternFill, 'fgColor') || getTagFull(patternFill, 'x:fgColor');
    if (fg) fill.fgColor = extractColor(fg);
    const bg = getTagFull(patternFill, 'bgColor') || getTagFull(patternFill, 'x:bgColor');
    if (bg) fill.bgColor = extractColor(bg);
  }
  return fill;
}

function extractBorderEdge(xml: string, tag: string): XlsxBorderEdge | undefined {
  const edgeXml = getTagFull(xml, tag) || getTagFull(xml, `x:${tag}`);
  if (!edgeXml) return undefined;
  const style = getAttr(edgeXml, 'style');
  if (!style || style === 'none') return undefined;
  const edge: XlsxBorderEdge = { style: style };
  const color = getTagFull(edgeXml, 'color') || getTagFull(edgeXml, 'x:color');
  if (color) edge.color = extractColor(color);
  return edge;
}

function extractBorderFromXml(xml: string): XlsxBorder {
  const border: XlsxBorder = {};
  border.left = extractBorderEdge(xml, 'left');
  border.right = extractBorderEdge(xml, 'right');
  border.top = extractBorderEdge(xml, 'top');
  border.bottom = extractBorderEdge(xml, 'bottom');
  border.diagonal = extractBorderEdge(xml, 'diagonal');
  if (getAttr(xml, 'diagonalUp') === '1') border.diagonalUp = true;
  if (getAttr(xml, 'diagonalDown') === '1') border.diagonalDown = true;
  return border;
}

function extractAlignmentFromXml(xml: string): XlsxAlignment | undefined {
  const alignXml = getTagFull(xml, 'alignment') || getTagFull(xml, 'x:alignment');
  if (!alignXml) return undefined;
  const a: XlsxAlignment = {};
  const h = getAttr(alignXml, 'horizontal');
  if (h) a.horizontal = h;
  const v = getAttr(alignXml, 'vertical');
  if (v) a.vertical = v;
  if (getAttr(alignXml, 'wrapText') === '1') a.wrapText = true;
  if (getAttr(alignXml, 'shrinkToFit') === '1') a.shrinkToFit = true;
  const rot = getAttr(alignXml, 'textRotation');
  if (rot) a.textRotation = parseInt(rot);
  const indent = getAttr(alignXml, 'indent');
  if (indent) a.indent = parseInt(indent);
  return a;
}

async function extractStyles(zip: JSZip): Promise<XlsxDesignProtocol['styles']> {
  const styles: XlsxDesignProtocol['styles'] = {
    fonts: [],
    fills: [],
    borders: [],
    numFmts: [],
    cellXfs: [],
    namedStyles: [],
    tableStyles: [],
  };

  const stylesFile = zip.file('xl/styles.xml');
  if (!stylesFile) return styles;

  const xml = await stylesFile.async('string');
  styles.rawStylesXml = xml;

  // Number formats
  const numFmtTags = getAllTags(xml, 'numFmt');
  for (const nf of numFmtTags) {
    const id = parseInt(getAttr(nf, 'numFmtId') || '0');
    // Attribute values are XML-escaped (`"▲"` arrives as `&quot;▲&quot;`);
    // keep the real format code so formatting works and the writer's
    // escXml does not double-escape it on a round trip.
    const code = decodeEntities(getAttr(nf, 'formatCode') || '');
    styles.numFmts.push({ id, formatCode: code });
  }

  // Fonts
  const fontsSection = getTagContent(xml, 'fonts') || getTagContent(xml, 'x:fonts');
  if (fontsSection) {
    const fontTags = getAllTags(fontsSection, 'font');
    if (fontTags.length === 0) {
      // Try with namespace prefix
      const xFontTags = getAllTags(fontsSection, 'x:font');
      for (const f of xFontTags) styles.fonts.push(extractFontFromXml(f));
    } else {
      for (const f of fontTags) styles.fonts.push(extractFontFromXml(f));
    }
  }

  // Fills
  const fillsSection = getTagContent(xml, 'fills') || getTagContent(xml, 'x:fills');
  if (fillsSection) {
    const fillTags =
      getAllTags(fillsSection, 'fill').length > 0
        ? getAllTags(fillsSection, 'fill')
        : getAllTags(fillsSection, 'x:fill');
    for (const f of fillTags) styles.fills.push(extractFillFromXml(f));
  }

  // Borders
  const bordersSection = getTagContent(xml, 'borders') || getTagContent(xml, 'x:borders');
  if (bordersSection) {
    const borderTags =
      getAllTags(bordersSection, 'border').length > 0
        ? getAllTags(bordersSection, 'border')
        : getAllTags(bordersSection, 'x:border');
    for (const b of borderTags) styles.borders.push(extractBorderFromXml(b));
  }

  // Cell format index table (cellXfs)
  const xfsSection = getTagContent(xml, 'cellXfs') || getTagContent(xml, 'x:cellXfs');
  if (xfsSection) {
    const xfTags =
      getAllTags(xfsSection, 'xf').length > 0
        ? getAllTags(xfsSection, 'xf')
        : getAllTags(xfsSection, 'x:xf');
    for (const xf of xfTags) {
      const cs: XlsxCellStyle = { xfXml: xf };
      const fontId = parseInt(getAttr(xf, 'fontId') || '0');
      const fillId = parseInt(getAttr(xf, 'fillId') || '0');
      const borderId = parseInt(getAttr(xf, 'borderId') || '0');
      const numFmtId = parseInt(getAttr(xf, 'numFmtId') || '0');

      if (styles.fonts[fontId]) cs.font = styles.fonts[fontId];
      if (styles.fills[fillId]) cs.fill = styles.fills[fillId];
      if (styles.borders[borderId]) cs.border = styles.borders[borderId];

      const builtinFmt = styles.numFmts.find((n) => n.id === numFmtId);
      if (builtinFmt) cs.numFmt = builtinFmt;
      else if (numFmtId > 0) cs.numFmt = { id: numFmtId, formatCode: getBuiltinNumFmt(numFmtId) };

      cs.alignment = extractAlignmentFromXml(xf);

      const prot = getTagFull(xf, 'protection') || getTagFull(xf, 'x:protection');
      if (prot) {
        cs.protection = {};
        if (getAttr(prot, 'locked') === '1') cs.protection.locked = true;
        if (getAttr(prot, 'hidden') === '1') cs.protection.hidden = true;
      }

      styles.cellXfs.push(cs);
    }
  }

  // Named styles
  const cellStylesSection = getTagContent(xml, 'cellStyles') || getTagContent(xml, 'x:cellStyles');
  if (cellStylesSection) {
    const csTags =
      getAllTags(cellStylesSection, 'cellStyle').length > 0
        ? getAllTags(cellStylesSection, 'cellStyle')
        : getAllTags(cellStylesSection, 'x:cellStyle');
    for (const cs of csTags) {
      const name = getAttr(cs, 'name') || 'Normal';
      const xfId = parseInt(getAttr(cs, 'xfId') || '0');
      const builtinId = getAttr(cs, 'builtinId');
      styles.namedStyles.push({
        name,
        xfId,
        builtinId: builtinId ? parseInt(builtinId) : undefined,
        style: styles.cellXfs[xfId] || {},
      });
    }
  }

  return styles;
}

/** Built-in formats (ECMA-376 §18.8.30 en-US) — aligned with GridCraft `numfmt::builtin`. */
function getBuiltinNumFmt(id: number): string {
  const builtins: { [key: number]: string } = {
    0: 'General',
    1: '0',
    2: '0.00',
    3: '#,##0',
    4: '#,##0.00',
    5: '"$"#,##0_);\\("$"#,##0\\)',
    6: '"$"#,##0_);[Red]\\("$"#,##0\\)',
    7: '"$"#,##0.00_);\\("$"#,##0.00\\)',
    8: '"$"#,##0.00_);[Red]\\("$"#,##0.00\\)',
    9: '0%',
    10: '0.00%',
    11: '0.00E+00',
    12: '# ?/?',
    13: '# ??/??',
    14: 'm/d/yyyy',
    15: 'd-mmm-yy',
    16: 'd-mmm',
    17: 'mmm-yy',
    18: 'h:mm AM/PM',
    19: 'h:mm:ss AM/PM',
    20: 'h:mm',
    21: 'h:mm:ss',
    22: 'm/d/yyyy h:mm',
    37: '#,##0 ;(#,##0)',
    38: '#,##0 ;[Red](#,##0)',
    39: '#,##0.00;(#,##0.00)',
    40: '#,##0.00;[Red](#,##0.00)',
    41: '_(* #,##0_);_(* \\(#,##0\\);_(* "-"_);_(@_)',
    42: '_("$"* #,##0_);_("$"* \\(#,##0\\);_("$"* "-"_);_(@_)',
    43: '_(* #,##0.00_);_(* \\(#,##0.00\\);_(* "-"??_);_(@_)',
    44: '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)',
    45: 'mm:ss',
    46: '[h]:mm:ss',
    47: 'mmss.0',
    48: '##0.0E+0',
    49: '@',
  };
  return builtins[id] || 'General';
}

// ─── Worksheet Extraction ────────────────────────────────────

async function extractWorksheet(
  zip: JSZip,
  sheetPath: string,
  sheetName: string,
  sheetId: string,
  sharedStrings: string[],
  date1904 = false
): Promise<XlsxWorksheet> {
  const ws: XlsxWorksheet = {
    id: sheetId,
    name: sheetName,
    columns: [],
    rows: [],
    mergeCells: [],
    tables: [],
    conditionalFormats: [],
    dataValidations: [],
  };

  const sheetFile = zip.file(sheetPath);
  if (!sheetFile) return ws;

  const xml = await sheetFile.async('string');

  // Dimension
  const dimTag = getTagFull(xml, 'dimension') || getTagFull(xml, 'x:dimension');
  if (dimTag) ws.dimension = getAttr(dimTag, 'ref');

  // Sheet properties
  const sheetPr = getTagFull(xml, 'sheetPr') || getTagFull(xml, 'x:sheetPr');
  if (sheetPr) ws.sheetPrXml = sheetPr;

  const sheetFormatPr = getTagFull(xml, 'sheetFormatPr') || getTagFull(xml, 'x:sheetFormatPr');
  if (sheetFormatPr) ws.sheetFormatPrXml = sheetFormatPr;

  // Worksheet-level <phoneticPr> sits after </sheetData>; cells never contain one.
  const afterData = xml.slice(Math.max(0, xml.search(/<\/(?:[\w.-]+:)?sheetData\s*>/)));
  const phoneticPr = getTagFull(afterData, 'phoneticPr') || getTagFull(afterData, 'x:phoneticPr');
  if (phoneticPr) ws.phoneticPrXml = phoneticPr;

  // Worksheet-level <extLst> is the last child: it carries x14 data validations
  // (list dropdowns that reference other sheets), sparklines and the like.
  const worksheetEnd = afterData.match(/<\/((?:[\w.-]+:)?)worksheet\s*>\s*$/);
  if (worksheetEnd) {
    const prefix = worksheetEnd[1].replace(/\./g, '\\.');
    const element = `${prefix}extLst`;
    const beforeEnd = afterData.slice(0, worksheetEnd.index).trimEnd();
    const tags = new RegExp(`<(\\/?)${element}(?=[\\s/>])[^>]*>`, 'g');
    let depth = 0;
    let start = 0;
    for (const tag of beforeEnd.matchAll(tags)) {
      if (tag[1]) {
        depth--;
        const end = tag.index + tag[0].length;
        if (depth === 0 && end === beforeEnd.length) {
          ws.extensions = beforeEnd.slice(start, end);
        }
      } else if (!tag[0].endsWith('/>')) {
        if (depth === 0) start = tag.index;
        depth++;
      }
    }
  }

  // Sheet view — preserve full <sheetViews> wrapper for faithful round-trip
  const svWrap = getTagFull(xml, 'sheetViews') || getTagFull(xml, 'x:sheetViews');
  const svTag = getTagFull(xml, 'sheetView') || getTagFull(xml, 'x:sheetView');
  if (svTag) {
    ws.sheetView = { rawXml: svWrap || svTag };
    if (getAttr(svTag, 'tabSelected') === '1') ws.sheetView.tabSelected = true;
    if (getAttr(svTag, 'showGridLines') === '0') ws.sheetView.showGridLines = false;
    const zoom = getAttr(svTag, 'zoomScale');
    if (zoom) ws.sheetView.zoomScale = parseInt(zoom);

    const pane = getTagFull(svTag, 'pane') || getTagFull(svTag, 'x:pane');
    if (pane) {
      const ySplit = getAttr(pane, 'ySplit');
      const xSplit = getAttr(pane, 'xSplit');
      if (ySplit) ws.sheetView.frozenRows = parseInt(ySplit);
      if (xSplit) ws.sheetView.frozenCols = parseInt(xSplit);
    }
  }

  // Columns
  const colTags = getAllTags(xml, 'col');
  if (colTags.length === 0) {
    const xColTags = getAllTags(xml, 'x:col');
    for (const c of xColTags) extractColDef(c, ws);
  } else {
    for (const c of colTags) extractColDef(c, ws);
  }

  // Rows and cells
  const rowTags = getAllTags(xml, 'row');
  const rowSource = rowTags.length > 0 ? rowTags : getAllTags(xml, 'x:row');
  for (const rowXml of rowSource) {
    const row = extractRow(rowXml, sharedStrings, date1904);
    if (row) ws.rows.push(row);
  }

  // Merge cells
  const mcTags = getAllTags(xml, 'mergeCell');
  const mcSource = mcTags.length > 0 ? mcTags : getAllTags(xml, 'x:mergeCell');
  for (const mc of mcSource) {
    const ref = getAttr(mc, 'ref');
    if (ref) ws.mergeCells.push({ ref });
  }

  // Auto filter
  const afTag = getTagFull(xml, 'autoFilter') || getTagFull(xml, 'x:autoFilter');
  if (afTag) {
    ws.autoFilter = { ref: getAttr(afTag, 'ref') || '', rawXml: afTag };
  }

  // Conditional formatting
  const cfTags = getAllTags(xml, 'conditionalFormatting');
  const cfSource = cfTags.length > 0 ? cfTags : getAllTags(xml, 'x:conditionalFormatting');
  for (const cf of cfSource) {
    const sqref = getAttr(cf, 'sqref') || '';
    const rules =
      getAllTags(cf, 'cfRule').length > 0 ? getAllTags(cf, 'cfRule') : getAllTags(cf, 'x:cfRule');
    ws.conditionalFormats.push({
      sqref,
      rules: rules.map((r) => ({
        type: getAttr(r, 'type') || '',
        priority: parseInt(getAttr(r, 'priority') || '0'),
        operator: getAttr(r, 'operator'),
        rawXml: r,
      })),
    });
  }

  // Data validations
  const dvTags = getAllTags(xml, 'dataValidation');
  const dvSource = dvTags.length > 0 ? dvTags : getAllTags(xml, 'x:dataValidation');
  for (const dv of dvSource) {
    ws.dataValidations.push({
      sqref: getAttr(dv, 'sqref') || '',
      type: getAttr(dv, 'type'),
      rawXml: dv,
    });
  }

  // Page setup and margins
  const psTag = getTagFull(xml, 'pageSetup') || getTagFull(xml, 'x:pageSetup');
  const pmTag = getTagFull(xml, 'pageMargins') || getTagFull(xml, 'x:pageMargins');
  if (psTag || pmTag) {
    // Combine pageMargins + pageSetup into a single rawXml block
    const rawParts = [pmTag, psTag].filter(Boolean).join('');
    ws.pageSetup = {
      paperSize: psTag ? parseInt(getAttr(psTag, 'paperSize') || '0') || undefined : undefined,
      orientation: psTag ? getAttr(psTag, 'orientation') : undefined,
      rawXml: rawParts || undefined,
    };
    if (pmTag) {
      ws.pageSetup.margins = {
        left: parseFloat(getAttr(pmTag, 'left') || '0.7'),
        right: parseFloat(getAttr(pmTag, 'right') || '0.7'),
        top: parseFloat(getAttr(pmTag, 'top') || '0.75'),
        bottom: parseFloat(getAttr(pmTag, 'bottom') || '0.75'),
        header: parseFloat(getAttr(pmTag, 'header') || '0.3'),
        footer: parseFloat(getAttr(pmTag, 'footer') || '0.3'),
      };
    }
  }

  // Drawing reference (extracted separately)
  const drawingTag = getTagFull(xml, 'drawing') || getTagFull(xml, 'x:drawing');
  if (drawingTag) {
    const rId = getAttr(drawingTag, 'r:id');
    if (rId) {
      ws.drawing = await extractDrawing(zip, sheetPath, rId);
    }
  }

  const legacyDrawing = getTagFull(xml, 'legacyDrawing') || getTagFull(xml, 'x:legacyDrawing');
  if (legacyDrawing) {
    ws.legacyDrawingRId = getAttr(legacyDrawing, 'r:id');
  }

  ws.hyperlinks = await extractHyperlinks(zip, sheetPath, xml);
  ws.comments = await extractComments(zip, sheetPath);

  return ws;
}

async function extractHyperlinks(
  zip: JSZip,
  sheetPath: string,
  sheetXml: string
): Promise<XlsxHyperlink[] | undefined> {
  const block = getTagFull(sheetXml, 'hyperlinks') || getTagFull(sheetXml, 'x:hyperlinks');
  if (!block) return undefined;
  const tags = getAllTags(block, 'hyperlink');
  const tagsNs = tags.length > 0 ? tags : getAllTags(block, 'x:hyperlink');
  if (tagsNs.length === 0) return undefined;

  const rels = await loadSheetRels(zip, sheetPath);
  const links: XlsxHyperlink[] = [];
  for (const h of tagsNs) {
    const ref = getAttr(h, 'ref');
    if (!ref) continue;
    const rId = getAttr(h, 'r:id');
    const location = getAttr(h, 'location');
    const tooltip = getAttr(h, 'tooltip');
    let target = '';
    let external = false;
    if (rId && rels.has(rId)) {
      target = rels.get(rId)!;
      external = true;
    }
    if (location) {
      target = target ? `${target}#${location}` : location.replace(/^#/, '');
    }
    if (!target) continue;
    links.push({ ref, target, tooltip, location, external });
  }
  return links.length > 0 ? links : undefined;
}

async function extractComments(zip: JSZip, sheetPath: string): Promise<XlsxComment[] | undefined> {
  const sheetDir = path.dirname(sheetPath);
  const relsPath = sheetDir + '/_rels/' + path.basename(sheetPath) + '.rels';
  const relsFile = zip.file(relsPath);
  if (!relsFile) return undefined;
  const relsXml = await relsFile.async('string');
  const commentRel = getAllTags(relsXml, 'Relationship').find((r) =>
    (getAttr(r, 'Type') || '').includes('/comments')
  );
  if (!commentRel) return undefined;
  const target = getAttr(commentRel, 'Target');
  if (!target) return undefined;
  const commentsPath = target.startsWith('/')
    ? target.substring(1)
    : resolveZipEntryPath(sheetDir, target);
  const commentsFile = zip.file(commentsPath) || zip.file('xl/' + target.replaceAll('../', ''));
  if (!commentsFile) return undefined;

  const xml = await commentsFile.async('string');
  const authors = getAllTags(xml, 'author').map((a) =>
    decodeSheetText(a.replace(/<\/?author[^>]*>/gi, ''))
  );
  const comments: XlsxComment[] = [];
  for (const c of getAllTags(xml, 'comment')) {
    const ref = getAttr(c, 'ref');
    if (!ref) continue;
    const authorId = parseInt(getAttr(c, 'authorId') || '0', 10);
    let text = '';
    const textTag = getTagFull(c, 'text') || getTagFull(c, 'x:text');
    if (textTag) {
      const tParts = getAllTags(textTag, 't').map((t) =>
        decodeSheetText(t.replace(/<\/?t[^>]*>/gi, ''))
      );
      text = tParts.join('');
    }
    const author = authors[authorId];
    // Excel prefixes notes with "Author:\n"
    if (author && text.startsWith(`${author}:`)) {
      text = text.slice(author.length + 1).replace(/^\n/, '');
    }
    comments.push({ ref, author, text });
  }
  return comments.length > 0 ? comments : undefined;
}

async function loadSheetRels(zip: JSZip, sheetPath: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const sheetDir = path.dirname(sheetPath);
  const relsPath = sheetDir + '/_rels/' + path.basename(sheetPath) + '.rels';
  const relsFile = zip.file(relsPath);
  if (!relsFile) return map;
  const relsXml = await relsFile.async('string');
  for (const r of getAllTags(relsXml, 'Relationship')) {
    const id = getAttr(r, 'Id');
    const target = getAttr(r, 'Target');
    if (id && target) map.set(id, target);
  }
  return map;
}

function extractColDef(xml: string, ws: XlsxWorksheet) {
  const min = parseInt(getAttr(xml, 'min') || '1');
  const max = parseInt(getAttr(xml, 'max') || '1');
  const col: XlsxColumn = { min, max };
  const width = getAttr(xml, 'width');
  if (width) col.width = parseFloat(width);
  if (getAttr(xml, 'customWidth') === '1') col.customWidth = true;
  if (getAttr(xml, 'hidden') === '1') col.hidden = true;
  const style = getAttr(xml, 'style');
  if (style) col.styleIndex = parseInt(style);
  if (getAttr(xml, 'bestFit') === '1') col.bestFit = true;
  ws.columns.push(col);
}

function extractRow(xml: string, sharedStrings: string[], date1904 = false): XlsxRow | null {
  const rowTag = openTag(xml);
  const rNum = getAttr(rowTag, 'r');
  if (!rNum) return null;

  const row: XlsxRow = {
    index: parseInt(rNum),
    cells: [],
  };

  const ht = getAttr(rowTag, 'ht');
  if (ht) row.height = parseFloat(ht);
  if (getAttr(rowTag, 'customHeight') === '1') row.customHeight = true;
  if (getAttr(rowTag, 'hidden') === '1') row.hidden = true;
  const outlineLevel = getAttr(rowTag, 'outlineLevel');
  if (outlineLevel) row.outlineLevel = parseInt(outlineLevel);
  const s = getAttr(rowTag, 's');
  if (s) row.styleIndex = parseInt(s);

  // Cells
  const cellTags = getAllTags(xml, 'c');
  const cellSource = cellTags.length > 0 ? cellTags : getAllTags(xml, 'x:c');
  for (const cXml of cellSource) {
    const cell = extractCell(cXml, sharedStrings, date1904);
    if (cell) row.cells.push(cell);
  }

  return row;
}

function extractCell(xml: string, sharedStrings: string[], date1904 = false): XlsxCell | null {
  const cellTag = openTag(xml);
  const ref = getAttr(cellTag, 'r');
  if (!ref) return null;

  const cell: XlsxCell = { ref };
  // Read t/s from <c> itself: `<f t="shared">` inside must not become the cell type.
  const t = getAttr(cellTag, 't');
  if (t) cell.type = t;
  const s = getAttr(cellTag, 's');
  if (s) cell.styleIndex = parseInt(s);

  // Value
  const vContent = getTagContent(xml, 'v') || getTagContent(xml, 'x:v');
  if (vContent !== undefined) {
    if (t === 's') {
      // Shared string reference — an empty string is a valid entry, so test
      // bounds rather than truthiness ('' must not fall back to the index).
      const idx = parseInt(vContent);
      cell.value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : vContent;
    } else if (t === 'b') {
      cell.value = vContent === '1';
    } else if (t === 'd') {
      // ISO datetime → Excel serial so number formats still apply (GridCraft sheet_read).
      const serial = parseIsoDatetimeToSerial(decodeEntities(vContent), date1904);
      if (serial !== null) {
        cell.type = 'n';
        cell.value = serial;
      } else {
        cell.value = decodeSheetText(vContent);
      }
    } else if (t === 'str' || t === 'e') {
      cell.value = decodeSheetText(vContent);
    } else if (t === 'n' || !t) {
      const num = parseFloat(vContent);
      cell.value = isNaN(num) ? decodeSheetText(vContent) : num;
    } else {
      cell.value = decodeSheetText(vContent);
    }
  }

  // Formula
  const fContent = getTagContent(xml, 'f') || getTagContent(xml, 'x:f');
  if (fContent) cell.formula = decodeSheetText(fContent);
  // Shared/array formulas: keep t/ref/si so dependents (`<f t="shared" si="0"/>`) survive.
  const fTag = getTagFull(xml, 'f') || getTagFull(xml, 'x:f');
  if (fTag) {
    const fOpen = openTag(fTag);
    const ft = getAttr(fOpen, 't');
    if (ft && ft !== 'normal') cell.formulaType = ft;
    const fref = getAttr(fOpen, 'ref');
    if (fref) cell.formulaRef = fref;
    const si = getAttr(fOpen, 'si');
    if (si !== undefined && si !== '') cell.formulaSharedIndex = parseInt(si);
  }

  // Inline string (plain `<t>` or rich `<r><t>` runs)
  if (t === 'inlineStr') {
    const isTag = getTagFull(xml, 'is') || getTagFull(xml, 'x:is');
    if (isTag) {
      cell.value = richTextFromItem(isTag);
    }
  }

  return cell;
}

// ─── Drawing Extraction ──────────────────────────────────────

async function extractDrawing(zip: JSZip, sheetPath: string, rId: string): Promise<XlsxDrawing> {
  const drawing: XlsxDrawing = { elements: [] };

  // Resolve relationship to find drawing path
  const sheetDir = path.dirname(sheetPath);
  const relsPath = sheetDir + '/_rels/' + path.basename(sheetPath) + '.rels';
  const relsFile = zip.file(relsPath);
  if (!relsFile) return drawing;

  const relsXml = await relsFile.async('string');
  const relTags = getAllTags(relsXml, 'Relationship');
  const drawingRel = relTags.find((r) => getAttr(r, 'Id') === rId);
  if (!drawingRel) return drawing;

  const drawingTarget = getAttr(drawingRel, 'Target');
  if (!drawingTarget) return drawing;

  const drawingPath = drawingTarget.startsWith('/')
    ? drawingTarget.substring(1)
    : path.join(sheetDir, drawingTarget).replace(/\\/g, '/');

  const normalizedPath = drawingPath.replace(/^xl\/\.\.\//, '');
  const drawingFile =
    zip.file(normalizedPath) ||
    zip.file(drawingPath) ||
    zip.file('xl/drawings/' + path.basename(drawingPath));
  if (!drawingFile) return drawing;

  const drawingXml = await drawingFile.async('string');
  drawing.rawXml = drawingXml;

  // Extract two-cell anchors
  const twoCellAnchors = getAllTags(drawingXml, 'xdr:twoCellAnchor');
  for (const anchor of twoCellAnchors) {
    const el = extractDrawingElement(anchor, 'twoCellAnchor');
    if (el) drawing.elements.push(el);
  }

  // Extract one-cell anchors
  const oneCellAnchors = getAllTags(drawingXml, 'xdr:oneCellAnchor');
  for (const anchor of oneCellAnchors) {
    const el = extractDrawingElement(anchor, 'oneCellAnchor');
    if (el) drawing.elements.push(el);
  }

  // Embed image data for pic elements
  const drawingDir = path.dirname(normalizedPath || drawingPath);
  const drawingRelsPath =
    drawingDir + '/_rels/' + path.basename(normalizedPath || drawingPath) + '.rels';
  const drawingRelsFile = zip.file(drawingRelsPath);
  if (drawingRelsFile) {
    const drawingRelsXml = await drawingRelsFile.async('string');
    for (const el of drawing.elements) {
      if (el.type === 'image' && el.rawXml) {
        const embedMatch = el.rawXml.match(/r:embed="([^"]*)"/);
        if (embedMatch) {
          const imgRelTag = getAllTags(drawingRelsXml, 'Relationship').find(
            (r) => getAttr(r, 'Id') === embedMatch[1]
          );
          if (imgRelTag) {
            const imgTarget = getAttr(imgRelTag, 'Target') || '';
            const imgPath = imgTarget.startsWith('/')
              ? imgTarget.substring(1)
              : path.join(drawingDir, imgTarget).replace(/\\/g, '/');
            const imgFile = zip.file(imgPath) || zip.file('xl/media/' + path.basename(imgTarget));
            if (imgFile) {
              const imgBuf = await imgFile.async('nodebuffer');
              el.imageData = imgBuf.toString('base64');
            }
          }
        }
      }
    }
  }

  return drawing;
}

function extractDrawingElement(xml: string, anchorType: string): XlsxDrawingElement | null {
  const anchor: XlsxDrawingAnchor = { type: anchorType };

  // From position
  const fromTag = getTagFull(xml, 'xdr:from');
  if (fromTag) {
    anchor.from = {
      col: parseInt(getTagContent(fromTag, 'xdr:col') || '0'),
      colOffset: emuToNum(getTagContent(fromTag, 'xdr:colOff')),
      row: parseInt(getTagContent(fromTag, 'xdr:row') || '0'),
      rowOffset: emuToNum(getTagContent(fromTag, 'xdr:rowOff')),
    };
  }

  // To position
  const toTag = getTagFull(xml, 'xdr:to');
  if (toTag) {
    anchor.to = {
      col: parseInt(getTagContent(toTag, 'xdr:col') || '0'),
      colOffset: emuToNum(getTagContent(toTag, 'xdr:colOff')),
      row: parseInt(getTagContent(toTag, 'xdr:row') || '0'),
      rowOffset: emuToNum(getTagContent(toTag, 'xdr:rowOff')),
    };
  }

  // Determine element type
  let elementType: XlsxDrawingElement['type'] = 'shape';
  let name: string | undefined;
  let text: string | undefined;
  let textRuns: XlsxTextRun[] | undefined;
  let spPrXml: string | undefined;
  let txBodyXml: string | undefined;
  let rawXml = xml;

  // Shape (xdr:sp)
  const spTag = getTagFull(xml, 'xdr:sp');
  if (spTag) {
    elementType = 'shape';
    const nvSpPr = getTagFull(spTag, 'xdr:nvSpPr');
    if (nvSpPr) {
      const cNvPr = getTagFull(nvSpPr, 'xdr:cNvPr');
      if (cNvPr) name = getAttr(cNvPr, 'name');
    }
    spPrXml = getTagFull(spTag, 'xdr:spPr');
    txBodyXml = getTagFull(spTag, 'xdr:txBody');

    // Extract text from txBody
    if (txBodyXml) {
      const { plainText, runs } = extractDrawingText(txBodyXml);
      text = plainText;
      textRuns = runs;
    }
  }

  // Picture (xdr:pic)
  const picTag = getTagFull(xml, 'xdr:pic');
  if (picTag) {
    elementType = 'image';
    const nvPicPr = getTagFull(picTag, 'xdr:nvPicPr');
    if (nvPicPr) {
      const cNvPr = getTagFull(nvPicPr, 'xdr:cNvPr');
      if (cNvPr) name = getAttr(cNvPr, 'name');
    }
  }

  // Group shape (xdr:grpSp)
  const grpTag = getTagFull(xml, 'xdr:grpSp');
  if (grpTag) {
    elementType = 'group';
  }

  // Connector (xdr:cxnSp)
  const cxnTag = getTagFull(xml, 'xdr:cxnSp');
  if (cxnTag) {
    elementType = 'connector';
  }

  return {
    type: elementType,
    anchor,
    name,
    text,
    textRuns,
    spPrXml,
    txBodyXml,
    rawXml,
  };
}

function extractDrawingText(txBodyXml: string): { plainText: string; runs: XlsxTextRun[] } {
  const runs: XlsxTextRun[] = [];
  let plainText = '';

  // Extract <a:r> (text runs) and <a:t> tags
  const aTags = getAllTags(txBodyXml, 'a:r');
  if (aTags.length > 0) {
    for (const aRun of aTags) {
      const tContent = getTagContent(aRun, 'a:t');
      if (tContent) {
        plainText += tContent;
        const run: XlsxTextRun = { text: tContent };
        const rPr = getTagFull(aRun, 'a:rPr');
        if (rPr) {
          run.font = {};
          const sz = getAttr(rPr, 'sz');
          if (sz) run.font.size = parseInt(sz) / 100;
          if (getAttr(rPr, 'b') === '1') run.font.bold = true;
          if (getAttr(rPr, 'i') === '1') run.font.italic = true;
          const solidFill = getTagFull(rPr, 'a:solidFill');
          if (solidFill) {
            const srgb = getTagFull(solidFill, 'a:srgbClr');
            if (srgb) run.font.color = { rgb: '#' + (getAttr(srgb, 'val') || '000000') };
          }
          const latin = getTagFull(rPr, 'a:latin');
          if (latin) run.font.name = getAttr(latin, 'typeface');
        }
        runs.push(run);
      }
    }
  } else {
    // Direct <a:t> without runs
    const directT = getAllTags(txBodyXml, 'a:t');
    for (const t of directT) {
      const content = t.replace(/<\/?a:t[^<>]*>/g, '').trim();
      if (content) {
        plainText += content;
        runs.push({ text: content });
      }
    }
  }

  return { plainText, runs };
}

// ─── Table Extraction ────────────────────────────────────────

async function extractTables(zip: JSZip, sheetPath: string): Promise<XlsxTable[]> {
  const tables: XlsxTable[] = [];
  const sheetDir = path.dirname(sheetPath);
  const relsPath = sheetDir + '/_rels/' + path.basename(sheetPath) + '.rels';
  const relsFile = zip.file(relsPath);
  if (!relsFile) return tables;

  const relsXml = await relsFile.async('string');
  const relTags = getAllTags(relsXml, 'Relationship');
  const tableRels = relTags.filter((r) => (getAttr(r, 'Type') || '').includes('table'));

  for (const rel of tableRels) {
    const target = getAttr(rel, 'Target');
    if (!target) continue;
    const tablePath = target.startsWith('/')
      ? target.substring(1)
      : resolveZipEntryPath(sheetDir, target);

    const tableFile = zip.file(tablePath) || zip.file('xl/' + target.replaceAll('../', ''));
    if (!tableFile) continue;

    const tableXml = await tableFile.async('string');
    const id = parseInt(getAttr(tableXml, 'id') || '0');
    const name = getAttr(tableXml, 'name') || '';
    const displayName = getAttr(tableXml, 'displayName') || name;
    const ref = getAttr(tableXml, 'ref') || '';

    const columns: XlsxTableColumn[] = [];
    const colTags = getAllTags(tableXml, 'tableColumn');
    for (const col of colTags) {
      columns.push({
        id: parseInt(getAttr(col, 'id') || '0'),
        name: getAttr(col, 'name') || '',
      });
    }

    tables.push({ id, name, displayName, ref, columns, rawXml: tableXml });
  }

  return tables;
}

// ─── Workbook Level Extraction ───────────────────────────────

async function extractWorkbook(zip: JSZip): Promise<{
  sheets: Array<{ name: string; sheetId: string; rId: string; state?: string }>;
  definedNames: XlsxDefinedName[];
  date1904: boolean;
}> {
  const result: {
    sheets: Array<{ name: string; sheetId: string; rId: string; state?: string }>;
    definedNames: XlsxDefinedName[];
    date1904: boolean;
  } = { sheets: [], definedNames: [], date1904: false };

  const wbFile = zip.file('xl/workbook.xml');
  if (!wbFile) return result;

  const xml = await wbFile.async('string');

  // workbookPr/@date1904 (GridCraft read.rs)
  const wbPr = getTagFull(xml, 'workbookPr') || getTagFull(xml, 'x:workbookPr');
  if (wbPr) {
    const flag = getAttr(wbPr, 'date1904');
    result.date1904 = flag === '1' || flag === 'true';
  }

  // Sheets
  const sheetTags = getAllTags(xml, 'sheet');
  const sheetSource = sheetTags.length > 0 ? sheetTags : getAllTags(xml, 'x:sheet');
  for (const s of sheetSource) {
    result.sheets.push({
      name: getAttr(s, 'name') || '',
      sheetId: getAttr(s, 'sheetId') || '',
      rId: getAttr(s, 'r:id') || '',
      state: getAttr(s, 'state'),
    });
  }

  // Defined names
  const dnTags = getAllTags(xml, 'definedName');
  const dnSource = dnTags.length > 0 ? dnTags : getAllTags(xml, 'x:definedName');
  for (const dn of dnSource) {
    const name = getAttr(dn, 'name') || '';
    const value = stripTags(dn, '').trim();
    const localSheetId = getAttr(dn, 'localSheetId');
    result.definedNames.push({
      name,
      value,
      localSheetId: localSheetId ? parseInt(localSheetId) : undefined,
      hidden: getAttr(dn, 'hidden') === '1',
    });
  }

  return result;
}

async function resolveSheetPaths(zip: JSZip): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');
  if (!relsFile) return map;

  const relsXml = await relsFile.async('string');
  const relTags = getAllTags(relsXml, 'Relationship');
  for (const r of relTags) {
    const id = getAttr(r, 'Id');
    const target = getAttr(r, 'Target');
    if (id && target) {
      const fullPath = target.startsWith('/') ? target.substring(1) : 'xl/' + target;
      map.set(id, fullPath);
    }
  }
  return map;
}

/** Resolve a workbook-relative rel target into a normalized zip entry path. */
function resolveZipEntryPath(sheetDir: string, target: string): string {
  const out: string[] = [];
  for (const seg of `${sheetDir}/${target.replace(/\\/g, '/')}`.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

// ─── Main Entry Point ────────────────────────────────────────

/** Accepts a file path or the raw .xlsx bytes. */
export async function distillXlsxDesign(source: string | Buffer): Promise<XlsxDesignProtocol> {
  const buffer =
    typeof source === 'string' ? (safeReadFile(source, { encoding: null }) as Buffer) : source;
  const zip = await JSZip.loadAsync(buffer);

  // 1. Theme
  const theme = await extractThemeAsync(zip);

  // 2. Shared strings
  const {
    plain: sharedStrings,
    rich: sharedStringsRich,
    phonetic: sharedStringsPhonetic,
  } = await extractSharedStrings(zip);

  // 3. Styles
  const styles = await extractStyles(zip);

  // 4. Workbook structure
  const wb = await extractWorkbook(zip);
  const sheetPaths = await resolveSheetPaths(zip);

  // 5. Worksheets
  const sheets: XlsxWorksheet[] = [];
  for (const sheet of wb.sheets) {
    const sheetPath = sheetPaths.get(sheet.rId);
    if (!sheetPath) continue;

    const ws = await extractWorksheet(
      zip,
      sheetPath,
      sheet.name,
      `sheet${sheet.sheetId}`,
      sharedStrings,
      wb.date1904
    );
    if (sheet.state) ws.state = sheet.state;

    // Extract tables for this sheet
    ws.tables = await extractTables(zip, sheetPath);

    sheets.push(ws);
  }

  // Capture all non-worksheet ZIP entries for faithful round-trip
  const rawParts: { [entryName: string]: string } = {};
  const skipPatterns = [
    /^xl\/worksheets\/sheet\d+\.xml$/,
    /^xl\/drawings\/drawing\d+\.xml$/,
    /^xl\/drawings\/_rels\//,
    /^xl\/media\//,
    /^xl\/styles\.xml$/,
    /^xl\/sharedStrings\.xml$/,
    /^xl\/theme\//,
    /^xl\/workbook\.xml$/,
    /^xl\/_rels\/workbook\.xml\.rels$/,
    /^docProps\//,
    /^xl\/tables\//,
  ];
  for (const [name, file] of Object.entries(zip.files)) {
    if (file.dir) continue;
    if (skipPatterns.some((p) => p.test(name))) continue;
    const data = await file.async('base64');
    rawParts[name] = data;
  }

  return {
    version: '1.0.0',
    generatedAt: nowIso(),
    theme,
    styles,
    sharedStrings,
    sharedStringsRich,
    sharedStringsPhonetic: sharedStringsPhonetic.some((p) => p) ? sharedStringsPhonetic : undefined,
    definedNames: wb.definedNames,
    workbookProperties: wb.date1904 ? { date1904: true } : undefined,
    sheets,
    rawParts: Object.keys(rawParts).length > 0 ? rawParts : undefined,
  };
}
