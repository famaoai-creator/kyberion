/**
 * Native DOCX Engine
 * Generates complete DOCX files from DocxDesignProtocol (ADF).
 * Follows the same architecture pattern as native-pptx-engine and native-xlsx-engine.
 */
import AdmZip from 'adm-zip';
import * as path from 'path';
import { nowIso } from '@agent/core/foundation/time';
import { safeExistsSync, safeReadFile } from '@agent/core/secure-io';
import { sanitizeXmlText } from '@agent/core/foundation/text-escaping';
import {
  DOCX_CHILD_ORDER,
  DOCX_IMAGE_CONTENT_TYPES,
  diagramPartContentType,
  docxElementInner,
  escapeDocxXml,
  mergeUnmodeledDocxChildren,
  normalizeSymChar,
  splitDocxTextToXml,
} from '@agent/core/media/docx-xml';
import {
  KYBERION_BRAND_FONT_STACK,
  resolveEastAsianFontFamily,
  resolveLatinFontFamily,
} from '@agent/core/design-fonts';
import type {
  DocxDesignProtocol,
  DocxBlockContent,
  DocxParagraph,
  DocxParagraphProperties,
  DocxParagraphContent,
  DocxRun,
  DocxRunProperties,
  DocxRunContent,
  DocxTable,
  DocxTableRow,
  DocxTableCell,
  DocxSectionProperties,
  DocxHeaderFooter,
  DocxBorderEdge,
  DocxShading,
  DocxTheme,
  DocxRevision,
  DocxRevisionKind,
  DocxSdtParts,
  DocxTagWrapperParts,
  DocxTagWrapperKind,
  DocxTextbox,
  DocxPassthroughPart,
  DocxContainerWrapper,
  DocxTableCellItem,
  DocxTableRowItem,
  DocxDrawing,
} from '@agent/core/contracts/docx-protocol';
import {
  docxBlockParagraphs,
  docxParagraphRuns,
  docxRawIsCurrent,
  docxHyperlinkContent,
} from '@agent/core/contracts/docx-protocol';

// Re-use PPTX engine's theme generator (DrawingML theme is identical)
import { generateTheme } from '@agent/core/media/native-pptx-engine/theme';

const WML_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RT_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** WordCraft-aligned XML escape for WordML text and attributes. */
const escXml = escapeDocxXml;

// ─── XML Generators ─────────────────────────────────────────

function borderEdgeXml(edge: DocxBorderEdge | undefined, tag: string): string {
  if (!edge) return '';
  let xml = `<w:${tag}`;
  if (edge.val) xml += ` w:val="${escXml(edge.val)}"`;
  if (edge.sz !== undefined) xml += ` w:sz="${edge.sz}"`;
  if (edge.space !== undefined) xml += ` w:space="${edge.space}"`;
  if (edge.color) xml += ` w:color="${edge.color}"`;
  xml += '/>';
  return xml;
}

function shadingXml(shd: DocxShading | undefined): string {
  if (!shd) return '';
  let xml = '<w:shd';
  if (shd.val) xml += ` w:val="${shd.val}"`;
  if (shd.color) xml += ` w:color="${shd.color}"`;
  if (shd.fill) xml += ` w:fill="${shd.fill}"`;
  xml += '/>';
  return xml;
}

function runPropertiesXml(rPr: DocxRunProperties | undefined): string {
  if (!rPr) return '';
  if (docxRawIsCurrent(rPr)) return `<w:rPr>${rPr.rawXml}</w:rPr>`;

  // Children follow the CT_RPr sequence (ECMA-376 §17.3.2): Word rejects or
  // ignores out-of-order members.
  let xml = '<w:rPr>';
  if (rPr.rStyle) xml += `<w:rStyle w:val="${escXml(rPr.rStyle)}"/>`;
  if (rPr.rFonts) {
    const f = rPr.rFonts;
    xml += '<w:rFonts';
    if (f.ascii) xml += ` w:ascii="${escXml(f.ascii)}"`;
    if (f.eastAsia) xml += ` w:eastAsia="${escXml(f.eastAsia)}"`;
    if (f.hAnsi) xml += ` w:hAnsi="${escXml(f.hAnsi)}"`;
    if (f.cs) xml += ` w:cs="${escXml(f.cs)}"`;
    if (f.hint) xml += ` w:hint="${escXml(f.hint)}"`;
    if (f.asciiTheme) xml += ` w:asciiTheme="${escXml(f.asciiTheme)}"`;
    if (f.eastAsiaTheme) xml += ` w:eastAsiaTheme="${escXml(f.eastAsiaTheme)}"`;
    if (f.hAnsiTheme) xml += ` w:hAnsiTheme="${escXml(f.hAnsiTheme)}"`;
    if (f.cstheme) xml += ` w:cstheme="${escXml(f.cstheme)}"`;
    xml += '/>';
  }
  // An explicit false is an override of the style ("not bold here"), so it is written out.
  xml += onOffXml('b', rPr.bold);
  xml += onOffXml('i', rPr.italic);
  xml += onOffXml('strike', rPr.strike);
  xml += onOffXml('dstrike', rPr.dstrike);
  xml += onOffXml('outline', rPr.outline);
  xml += onOffXml('shadow', rPr.shadow);
  xml += onOffXml('emboss', rPr.emboss);
  xml += onOffXml('imprint', rPr.imprint);
  xml += onOffXml('vanish', rPr.vanish);
  if (rPr.color?.val) {
    xml += `<w:color w:val="${rPr.color.val}"`;
    if (rPr.color.theme) xml += ` w:themeColor="${rPr.color.theme}"`;
    xml += '/>';
  }
  if (rPr.spacing !== undefined) xml += `<w:spacing w:val="${rPr.spacing}"/>`;
  if (rPr.sz) xml += `<w:sz w:val="${rPr.sz}"/>`;
  if (rPr.szCs) xml += `<w:szCs w:val="${rPr.szCs}"/>`;
  if (rPr.highlight) xml += `<w:highlight w:val="${rPr.highlight}"/>`;
  if (rPr.underline) xml += `<w:u w:val="${rPr.underline}"/>`;
  xml += shadingXml(rPr.shd);
  if (rPr.vertAlign) xml += `<w:vertAlign w:val="${escXml(rPr.vertAlign)}"/>`;
  if (rPr.lang && (rPr.lang.val || rPr.lang.eastAsia || rPr.lang.bidi)) {
    xml += '<w:lang';
    if (rPr.lang.val) xml += ` w:val="${escXml(rPr.lang.val)}"`;
    if (rPr.lang.eastAsia) xml += ` w:eastAsia="${escXml(rPr.lang.eastAsia)}"`;
    if (rPr.lang.bidi) xml += ` w:bidi="${escXml(rPr.lang.bidi)}"`;
    xml += '/>';
  }
  return wrapMerged(
    'rPr',
    xml.slice('<w:rPr>'.length),
    rPr.rawXml,
    RPR_OWNED,
    DOCX_CHILD_ORDER.rPr
  );
}

function onOffXml(tag: string, value: boolean | undefined): string {
  if (value === true) return `<w:${tag}/>`;
  if (value === false) return `<w:${tag} w:val="0"/>`;
  return '';
}

// Children each distiller reads into a structured field. On re-render these are
// authoritative; every other child of the source block is carried over verbatim.
const RPR_OWNED = new Set([
  'rStyle',
  'rFonts',
  'b',
  'i',
  'strike',
  'dstrike',
  'outline',
  'shadow',
  'vanish',
  'color',
  'spacing',
  'sz',
  'szCs',
  'highlight',
  'u',
  'shd',
  'vertAlign',
  'lang',
]);
const PPR_OWNED = new Set([
  'pStyle',
  'keepNext',
  'keepLines',
  'pageBreakBefore',
  'widowControl',
  'numPr',
  'pBdr',
  'shd',
  'spacing',
  'ind',
  'jc',
  'outlineLvl',
  'rPr',
  'sectPr',
]);
const TBLPR_OWNED = new Set(['tblStyle', 'tblW', 'jc', 'tblBorders']);
const TRPR_OWNED = new Set(['trHeight', 'tblHeader', 'cantSplit']);
const TCPR_OWNED = new Set(['tcW', 'gridSpan', 'vMerge', 'tcBorders', 'shd', 'vAlign']);
const SECTPR_OWNED = new Set(['headerReference', 'footerReference', 'pgSz', 'pgMar', 'titlePg']);

/**
 * Close a structured property block, carrying over the source block's children
 * the model does not represent (see mergeUnmodeledDocxChildren). `rawXml` is the
 * block's inner XML for rPr/pPr and the whole element for the other blocks.
 */
function wrapMerged(
  tag: string,
  renderedInner: string,
  rawXml: string | undefined,
  owned: ReadonlySet<string>,
  order: readonly string[]
): string {
  const wrapped = rawXml !== undefined && new RegExp(`^\\s*<w:${tag}[\\s/>]`).test(rawXml);
  const rawInner = wrapped ? docxElementInner(rawXml) : rawXml;
  return `<w:${tag}>${mergeUnmodeledDocxChildren(renderedInner, rawInner, owned, order)}</w:${tag}>`;
}

/** Close the last open `<w:tag>` of `xml` (written by a structured renderer) via wrapMerged. */
function closeMerged(
  xml: string,
  tag: string,
  rawXml: string | undefined,
  owned: ReadonlySet<string>,
  order: readonly string[]
): string {
  const open = `<w:${tag}>`;
  const start = xml.lastIndexOf(open);
  return (
    xml.slice(0, start) + wrapMerged(tag, xml.slice(start + open.length), rawXml, owned, order)
  );
}

function drawingXml(drawing: DocxDrawing): string {
  if (drawing.rawXml) return `<w:drawing>${drawing.rawXml}</w:drawing>`;
  // Structured inline image: callers supply an rId (registered in
  // document.xml.rels) plus an extent in EMUs — the engine builds the
  // wp:inline wrapper. Round-tripped drawings still arrive as rawXml and
  // bypass this entirely.
  if (drawing.imageRId && drawing.extent) {
    const cx = Math.round(drawing.extent.cx);
    const cy = Math.round(drawing.extent.cy);
    const name = escXml(drawing.name || 'Figure');
    // wp:docPr ids must be unique within the part — hash the full rId
    // string so digit-suffix collisions (rId1 vs rIdImg1) can't occur.
    const docPrId = [...String(drawing.imageRId)].reduce((a, c) => a + c.charCodeAt(0), 0) || 1;
    return (
      `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
      `<wp:extent cx="${cx}" cy="${cy}"/>` +
      `<wp:docPr id="${docPrId}" name="${name}"` +
      (drawing.description ? ` descr="${escXml(drawing.description)}"` : '') +
      `/>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
      `<pic:pic>` +
      `<pic:nvPicPr><pic:cNvPr id="0" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${drawing.imageRId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`
    );
  }
  return '';
}

function runContentXml(c: DocxRunContent): string {
  switch (c.type) {
    // Split tabs / breaks / soft hyphens into dedicated elements (WordCraft pieces).
    case 'text':
      return splitDocxTextToXml(c.text);
    case 'break':
      return c.breakType ? `<w:br w:type="${escXml(c.breakType)}"/>` : '<w:br/>';
    case 'tab':
      return '<w:tab/>';
    case 'cr':
      return '<w:cr/>';
    case 'softHyphen':
      return '<w:softHyphen/>';
    case 'noBreakHyphen':
      return '<w:noBreakHyphen/>';
    case 'drawing':
      return drawingXml(c.drawing);
    case 'fieldChar':
      return `<w:fldChar w:fldCharType="${escXml(c.fldCharType)}"/>`;
    case 'instrText':
      return `<w:instrText xml:space="preserve">${escXml(c.text)}</w:instrText>`;
    case 'delText':
      return `<w:delText xml:space="preserve">${escXml(c.text)}</w:delText>`;
    case 'sym': {
      const char = normalizeSymChar(c.char);
      return char ? `<w:sym w:font="${escXml(c.font)}" w:char="${char}"/>` : '';
    }
    case 'textbox':
      return textboxShapeXml(c.shapeXml, c.textboxes);
    case 'rawXml':
      return c.xml;
    default:
      return '';
  }
}

/**
 * A shape with text frames: the source shape XML verbatim around each frame. An
 * untouched frame is written back verbatim; an edited one from its blocks. A
 * fallback copy whose counterpart was edited (and that was not edited itself) is
 * rewritten from the counterpart, keeping `mc:Choice` and `mc:Fallback` in step.
 */
function textboxShapeXml(shapeXml: string[], textboxes: DocxTextbox[]): string {
  let xml = shapeXml[0] ?? '';
  textboxes.forEach((textbox, i) => {
    const counterpart = textbox.mirrorOf === undefined ? undefined : textboxes[textbox.mirrorOf];
    const source =
      counterpart && !docxRawIsCurrent(counterpart) && docxRawIsCurrent(textbox)
        ? counterpart
        : textbox;
    xml += docxRawIsCurrent(source)
      ? (source.rawXml ?? '')
      : source.content.map(blockContentXml).join('');
    xml += shapeXml[i + 1] ?? '';
  });
  return xml;
}

function runXml(run: DocxRun): string {
  let xml = '<w:r>';
  xml += runPropertiesXml(run.rPr);
  for (const c of run.content) {
    xml += runContentXml(c);
  }
  xml += '</w:r>';
  return xml;
}

function paragraphPropertiesXml(pPr: DocxParagraphProperties | undefined): string {
  if (!pPr) return '';
  if (docxRawIsCurrent(pPr)) return `<w:pPr>${pPr.rawXml}</w:pPr>`;

  // Children follow the CT_PPr sequence (ECMA-376 §17.3.1.26).
  let xml = '<w:pPr>';
  if (pPr.pStyle) xml += `<w:pStyle w:val="${escXml(pPr.pStyle)}"/>`;
  if (pPr.keepNext) xml += '<w:keepNext/>';
  if (pPr.keepLines) xml += '<w:keepLines/>';
  if (pPr.pageBreakBefore) xml += '<w:pageBreakBefore/>';
  if (pPr.widowControl === false) xml += '<w:widowControl w:val="0"/>';
  else if (pPr.widowControl === true) xml += '<w:widowControl/>';

  if (pPr.numPr) {
    xml += `<w:numPr><w:ilvl w:val="${pPr.numPr.ilvl}"/><w:numId w:val="${pPr.numPr.numId}"/></w:numPr>`;
  }

  if (pPr.pBdr) {
    xml += '<w:pBdr>';
    if (pPr.pBdr.top) xml += borderEdgeXml(pPr.pBdr.top, 'top');
    if (pPr.pBdr.left) xml += borderEdgeXml(pPr.pBdr.left, 'left');
    if (pPr.pBdr.bottom) xml += borderEdgeXml(pPr.pBdr.bottom, 'bottom');
    if (pPr.pBdr.right) xml += borderEdgeXml(pPr.pBdr.right, 'right');
    if (pPr.pBdr.between) xml += borderEdgeXml(pPr.pBdr.between, 'between');
    xml += '</w:pBdr>';
  }

  xml += shadingXml(pPr.shd);

  if (pPr.spacing) {
    const s = pPr.spacing;
    xml += '<w:spacing';
    if (s.before !== undefined) xml += ` w:before="${s.before}"`;
    if (s.beforeLines !== undefined) xml += ` w:beforeLines="${s.beforeLines}"`;
    if (s.beforeAutospacing !== undefined)
      xml += ` w:beforeAutospacing="${s.beforeAutospacing ? 1 : 0}"`;
    if (s.after !== undefined) xml += ` w:after="${s.after}"`;
    if (s.afterLines !== undefined) xml += ` w:afterLines="${s.afterLines}"`;
    if (s.afterAutospacing !== undefined)
      xml += ` w:afterAutospacing="${s.afterAutospacing ? 1 : 0}"`;
    if (s.line !== undefined) xml += ` w:line="${s.line}"`;
    if (s.lineRule) xml += ` w:lineRule="${escXml(s.lineRule)}"`;
    xml += '/>';
  }

  if (pPr.ind) {
    const ind = pPr.ind;
    xml += '<w:ind';
    if (ind.leftChars !== undefined) xml += ` w:leftChars="${ind.leftChars}"`;
    if (ind.left !== undefined) xml += ` w:left="${ind.left}"`;
    if (ind.rightChars !== undefined) xml += ` w:rightChars="${ind.rightChars}"`;
    if (ind.right !== undefined) xml += ` w:right="${ind.right}"`;
    if (ind.hangingChars !== undefined) xml += ` w:hangingChars="${ind.hangingChars}"`;
    if (ind.hanging !== undefined) xml += ` w:hanging="${ind.hanging}"`;
    if (ind.firstLineChars !== undefined) xml += ` w:firstLineChars="${ind.firstLineChars}"`;
    if (ind.firstLine !== undefined) xml += ` w:firstLine="${ind.firstLine}"`;
    xml += '/>';
  }

  if (pPr.jc) xml += `<w:jc w:val="${escXml(pPr.jc)}"/>`;
  if (pPr.outlineLevel !== undefined) xml += `<w:outlineLvl w:val="${pPr.outlineLevel}"/>`;
  if (pPr.rPr) xml += runPropertiesXml(pPr.rPr);
  // Intermediate section break (must be last child of pPr per OOXML spec)
  if (pPr.sectPr) xml += sectionPropertiesXml(pPr.sectPr);
  return wrapMerged(
    'pPr',
    xml.slice('<w:pPr>'.length),
    pPr.rawXml,
    PPR_OWNED,
    DOCX_CHILD_ORDER.pPr
  );
}

function paragraphContentXml(pc: DocxParagraphContent): string {
  switch (pc.type) {
    case 'run':
      return runXml(pc.run);
    case 'hyperlink': {
      let xml = '<w:hyperlink';
      if (pc.hyperlink.rId) xml += ` r:id="${pc.hyperlink.rId}"`;
      if (pc.hyperlink.anchor) xml += ` w:anchor="${escXml(pc.hyperlink.anchor)}"`;
      if (pc.hyperlink.extraAttrs) xml += ` ${pc.hyperlink.extraAttrs}`;
      xml += '>';
      xml += paragraphContentListXml(docxHyperlinkContent(pc.hyperlink));
      xml += '</w:hyperlink>';
      return xml;
    }
    case 'bookmarkStart':
      return `<w:bookmarkStart w:id="${pc.bookmark.id}" w:name="${escXml(pc.bookmark.name)}"/>`;
    case 'bookmarkEnd':
      return `<w:bookmarkEnd w:id="${pc.id}"/>`;
    case 'ins':
    case 'del':
    case 'moveFrom':
    case 'moveTo':
      return revisionXml(pc.type, pc.revision, paragraphContentListXml(pc.content));
    case 'sdt':
      return sdtXml(pc, paragraphContentListXml(pc.content));
    case 'smartTag':
    case 'customXml':
    case 'fldSimple':
    case 'dir':
    case 'bdo':
      return tagWrapperXml(pc.type, pc, paragraphContentListXml(pc.content));
    case 'rawXml':
      return pc.xml;
    default:
      return '';
  }
}

function paragraphContentListXml(content: DocxParagraphContent[]): string {
  return content.map(paragraphContentXml).join('');
}

function revisionXml(
  tag: DocxRevisionKind,
  revision: DocxRevision | undefined,
  inner: string
): string {
  let xml = `<w:${tag}`;
  if (revision?.id !== undefined) xml += ` w:id="${escXml(revision.id)}"`;
  if (revision?.author !== undefined) xml += ` w:author="${escXml(revision.author)}"`;
  if (revision?.date !== undefined) xml += ` w:date="${escXml(revision.date)}"`;
  if (revision?.extraAttrs) xml += ` ${revision.extraAttrs}`;
  return `${xml}>${inner}</w:${tag}>`;
}

/** A content control: source sdtPr / sdtEndPr verbatim around the rendered content. */
function sdtXml(parts: DocxSdtParts, inner: string): string {
  return (
    `<w:sdt>${parts.sdtPrXml ?? ''}${parts.sdtEndPrXml ?? ''}` +
    `<w:sdtContent>${inner}</w:sdtContent></w:sdt>`
  );
}

/** Custom markup / simple field / bidi wrapper: source start-tag attributes and properties verbatim around the content. */
function tagWrapperXml(tag: DocxTagWrapperKind, parts: DocxTagWrapperParts, inner: string): string {
  const attrs = parts.attrs ? ` ${parts.attrs}` : '';
  return `<w:${tag}${attrs}>${parts.propsXml ?? ''}${inner}</w:${tag}>`;
}

/** Row- / cell-level wrapper (content control or custom markup). */
function containerWrapperXml(wrapper: DocxContainerWrapper, inner: string): string {
  return wrapper.type === 'sdt'
    ? sdtXml(wrapper, inner)
    : tagWrapperXml('customXml', wrapper, inner);
}

function paragraphXml(p: DocxParagraph): string {
  if (p.rawXml) return p.rawXml;
  let xml = '<w:p>';
  xml += paragraphPropertiesXml(p.pPr);
  for (const pc of p.content) {
    xml += paragraphContentXml(pc);
  }
  xml += '</w:p>';
  return xml;
}

function tableCellXml(cell: DocxTableCell): string {
  let xml = '<w:tc>';
  if (cell.tcPr) {
    if (docxRawIsCurrent(cell.tcPr)) {
      xml += cell.tcPr.rawXml;
    } else {
      xml += '<w:tcPr>';
      if (cell.tcPr.tcW)
        xml += `<w:tcW w:w="${cell.tcPr.tcW.w}" w:type="${escXml(cell.tcPr.tcW.type)}"/>`;
      if (cell.tcPr.gridSpan) xml += `<w:gridSpan w:val="${cell.tcPr.gridSpan}"/>`;
      if (cell.tcPr.vMerge === 'restart') xml += '<w:vMerge w:val="restart"/>';
      else if (cell.tcPr.vMerge === 'continue') xml += '<w:vMerge/>';
      if (cell.tcPr.tcBorders) {
        xml += '<w:tcBorders>';
        if (cell.tcPr.tcBorders.top) xml += borderEdgeXml(cell.tcPr.tcBorders.top, 'top');
        if (cell.tcPr.tcBorders.left) xml += borderEdgeXml(cell.tcPr.tcBorders.left, 'left');
        if (cell.tcPr.tcBorders.bottom) xml += borderEdgeXml(cell.tcPr.tcBorders.bottom, 'bottom');
        if (cell.tcPr.tcBorders.right) xml += borderEdgeXml(cell.tcPr.tcBorders.right, 'right');
        xml += '</w:tcBorders>';
      }
      xml += shadingXml(cell.tcPr.shd);
      if (cell.tcPr.vAlign) xml += `<w:vAlign w:val="${escXml(cell.tcPr.vAlign)}"/>`;
      xml = closeMerged(xml, 'tcPr', cell.tcPr.rawXml, TCPR_OWNED, DOCX_CHILD_ORDER.tcPr);
    }
  }
  for (const block of cell.content) {
    xml += blockContentXml(block);
  }
  // Ensure at least one paragraph (required by spec)
  if (cell.content.length === 0) xml += '<w:p/>';
  xml += '</w:tc>';
  return xml;
}

function tableRowXml(row: DocxTableRow): string {
  let xml = '<w:tr>';
  // Table property exceptions (verbatim) precede the row properties.
  if (row.tblPrExXml) xml += row.tblPrExXml;
  if (row.trPr) {
    if (docxRawIsCurrent(row.trPr)) {
      xml += row.trPr.rawXml;
    } else {
      xml += '<w:trPr>';
      if (row.trPr.trHeight) {
        xml += `<w:trHeight w:val="${row.trPr.trHeight.val}"`;
        if (row.trPr.trHeight.hRule) xml += ` w:hRule="${escXml(row.trPr.trHeight.hRule)}"`;
        xml += '/>';
      }
      if (row.trPr.tblHeader) xml += '<w:tblHeader/>';
      if (row.trPr.cantSplit) xml += '<w:cantSplit/>';
      xml = closeMerged(xml, 'trPr', row.trPr.rawXml, TRPR_OWNED, DOCX_CHILD_ORDER.trPr);
    }
  }
  xml += row.cells.map(tableCellItemXml).join('');
  xml += '</w:tr>';
  return xml;
}

function tableCellItemXml(item: DocxTableCellItem): string {
  if (item.type === 'rawXml') return item.xml;
  return item.type === 'sdt' || item.type === 'customXml'
    ? containerWrapperXml(item, item.cells.map(tableCellItemXml).join(''))
    : tableCellXml(item);
}

function tableRowItemXml(item: DocxTableRowItem): string {
  if (item.type === 'rawXml') return item.xml;
  return item.type === 'sdt' || item.type === 'customXml'
    ? containerWrapperXml(item, item.rows.map(tableRowItemXml).join(''))
    : tableRowXml(item);
}

function tableXml(table: DocxTable): string {
  if (table.rawXml) return table.rawXml;

  let xml = '<w:tbl>';
  if (table.tblPr) {
    if (docxRawIsCurrent(table.tblPr)) {
      xml += table.tblPr.rawXml;
    } else {
      xml += '<w:tblPr>';
      if (table.tblPr.tblStyle) xml += `<w:tblStyle w:val="${escXml(table.tblPr.tblStyle)}"/>`;
      if (table.tblPr.tblW)
        xml += `<w:tblW w:w="${table.tblPr.tblW.w}" w:type="${escXml(table.tblPr.tblW.type)}"/>`;
      if (table.tblPr.jc) xml += `<w:jc w:val="${table.tblPr.jc}"/>`;
      if (table.tblPr.tblBorders) {
        xml += '<w:tblBorders>';
        const b = table.tblPr.tblBorders;
        if (b.top) xml += borderEdgeXml(b.top, 'top');
        if (b.left) xml += borderEdgeXml(b.left, 'left');
        if (b.bottom) xml += borderEdgeXml(b.bottom, 'bottom');
        if (b.right) xml += borderEdgeXml(b.right, 'right');
        if (b.insideH) xml += borderEdgeXml(b.insideH, 'insideH');
        if (b.insideV) xml += borderEdgeXml(b.insideV, 'insideV');
        xml += '</w:tblBorders>';
      }
      if (table.tblPr.tblCellMar) {
        const m = table.tblPr.tblCellMar;
        xml += '<w:tblCellMar>';
        if (m.top !== undefined) xml += `<w:top w:w="${m.top}" w:type="dxa"/>`;
        if (m.left !== undefined) xml += `<w:left w:w="${m.left}" w:type="dxa"/>`;
        if (m.bottom !== undefined) xml += `<w:bottom w:w="${m.bottom}" w:type="dxa"/>`;
        if (m.right !== undefined) xml += `<w:right w:w="${m.right}" w:type="dxa"/>`;
        xml += '</w:tblCellMar>';
      }
      xml = closeMerged(xml, 'tblPr', table.tblPr.rawXml, TBLPR_OWNED, DOCX_CHILD_ORDER.tblPr);
    }
  }

  // Grid
  if (table.tblGrid.length > 0) {
    xml += '<w:tblGrid>';
    for (const w of table.tblGrid) {
      xml += `<w:gridCol w:w="${w}"/>`;
    }
    xml += '</w:tblGrid>';
  }

  xml += table.rows.map(tableRowItemXml).join('');
  xml += '</w:tbl>';
  return xml;
}

function blockContentXml(block: DocxBlockContent): string {
  switch (block.type) {
    case 'paragraph':
      return paragraphXml(block.paragraph);
    case 'table':
      return tableXml(block.table);
    case 'sdt':
      return block.rawXml ?? sdtXml(block, block.content.map(blockContentXml).join(''));
    case 'customXml':
      return tagWrapperXml('customXml', block, block.content.map(blockContentXml).join(''));
    case 'ins':
    case 'del':
    case 'moveFrom':
    case 'moveTo':
      return revisionXml(block.type, block.revision, block.content.map(blockContentXml).join(''));
    case 'rawXml':
      return block.xml;
    default:
      return '';
  }
}

function sectionPropertiesXml(sect: DocxSectionProperties): string {
  if (docxRawIsCurrent(sect)) return sect.rawXml as string;

  let xml = '<w:sectPr>';
  if (sect.headerRefs) {
    for (const ref of sect.headerRefs) {
      xml += `<w:headerReference w:type="${escXml(ref.type)}" r:id="${ref.rId}"/>`;
    }
  }
  if (sect.footerRefs) {
    for (const ref of sect.footerRefs) {
      xml += `<w:footerReference w:type="${escXml(ref.type)}" r:id="${ref.rId}"/>`;
    }
  }
  if (sect.pgSz) {
    xml += `<w:pgSz w:w="${sect.pgSz.w}" w:h="${sect.pgSz.h}"`;
    if (sect.pgSz.orient) xml += ` w:orient="${escXml(sect.pgSz.orient)}"`;
    xml += '/>';
  }
  if (sect.pgMar) {
    const m = sect.pgMar;
    xml += `<w:pgMar w:top="${m.top}" w:right="${m.right}" w:bottom="${m.bottom}" w:left="${m.left}" w:header="${m.header}" w:footer="${m.footer}"`;
    if (m.gutter !== undefined) xml += ` w:gutter="${m.gutter}"`;
    xml += '/>';
  }
  if (sect.titlePg) xml += '<w:titlePg/>';
  if (sect.cols) {
    xml += '<w:cols';
    if (sect.cols.num) xml += ` w:num="${sect.cols.num}"`;
    if (sect.cols.space) xml += ` w:space="${sect.cols.space}"`;
    xml += '/>';
  }
  if (sect.docGrid) {
    xml += '<w:docGrid';
    if (sect.docGrid.linePitch) xml += ` w:linePitch="${sect.docGrid.linePitch}"`;
    if (sect.docGrid.type) xml += ` w:type="${sect.docGrid.type}"`;
    xml += '/>';
  }
  return closeMerged(xml, 'sectPr', sect.rawXml, SECTPR_OWNED, DOCX_CHILD_ORDER.sectPr);
}

// ─── Part Generators ────────────────────────────────────────

/** Content types for passthrough parts that need an explicit Override. */
const PASSTHROUGH_CONTENT_TYPES: Record<string, string> = {
  'word/settings.xml':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
  'word/footnotes.xml':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
  'word/endnotes.xml':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml',
  'word/comments.xml':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
  'word/people.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.people+xml',
};

/** Relationship type URIs that do not live under RT_BASE. */
const REL_TYPE_URIS: Record<string, string> = {
  people: 'http://schemas.microsoft.com/office/2017/10/relationships/people',
};

function relTypeUri(type: string): string {
  return REL_TYPE_URIS[type] || `${RT_BASE}/${type}`;
}

/** Resolve a document.xml.rels target to its package-relative part path. */
function relTargetPartPath(target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  if (target.startsWith('../')) return target.slice(3);
  return `word/${target}`;
}

function generateContentTypes(
  hasNumbering: boolean,
  headersFooters: DocxHeaderFooter[],
  relationships: DocxDesignProtocol['relationships'],
  passthroughParts: DocxDesignProtocol['passthroughParts']
): string {
  // Always declare common raster types; add extras from used media (WordCraft parts.rs).
  const imageExts = new Set(['png', 'jpeg', 'gif', 'bmp', 'tiff']);
  for (const rel of relationships) {
    if (rel.type !== 'image') continue;
    const ext = path.extname(rel.target).replace(/^\./, '').toLowerCase();
    if (DOCX_IMAGE_CONTENT_TYPES[ext]) imageExts.add(ext);
  }

  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>`;
  for (const ext of imageExts) {
    const ct = DOCX_IMAGE_CONTENT_TYPES[ext];
    if (ct) xml += `\n  <Default Extension="${ext}" ContentType="${ct}"/>`;
  }
  xml += `
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>
  <Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`;

  if (hasNumbering) {
    xml += `\n  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`;
  }

  for (const hf of headersFooters) {
    const target = relationships.find((r) => r.id === hf.rId)?.target || `${hf.type}1.xml`;
    const contentType =
      hf.type === 'header'
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'
        : 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml';
    xml += `\n  <Override PartName="/word/${target}" ContentType="${contentType}"/>`;
  }

  // A carried part declares its source content type (falling back to the known
  // ones); a part already declared above (core / app properties, font table) is not
  // declared twice.
  const declared = new Set([...xml.matchAll(/PartName="([^"]+)"/g)].map((m) => m[1]));
  for (const part of passthroughParts || []) {
    if (declared.has(`/${part.path}`)) continue;
    const contentType =
      part.contentType ||
      PASSTHROUGH_CONTENT_TYPES[part.path] ||
      diagramPartContentType(part.path) ||
      (/^customXml\/itemProps\d*\.xml$/.test(part.path)
        ? 'application/vnd.openxmlformats-officedocument.customXmlProperties+xml'
        : /^customXml\/item\d*\.xml$/.test(part.path)
          ? 'application/xml'
          : null);
    if (contentType) {
      xml += `\n  <Override PartName="/${sanitizeXmlText(part.path)}" ContentType="${sanitizeXmlText(contentType)}"/>`;
    }
  }

  xml += '\n</Types>';
  return xml;
}

const PKG_CORE_PROPS_REL =
  'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';

/**
 * Package relationships: the source ones whose targets this writer emits (main
 * document, core / app / custom properties, thumbnail, any carried part) keep
 * their ids and types; the main document, core and app properties are added
 * with non-colliding ids when the source did not have them.
 */
function generateGlobalRels(protocol: DocxDesignProtocol): string {
  const written = new Set([
    'word/document.xml',
    'docProps/core.xml',
    'docProps/app.xml',
    ...(protocol.passthroughParts || []).map((part) => part.path),
  ]);
  const required = [
    { type: `${RT_BASE}/officeDocument`, target: 'word/document.xml' },
    { type: PKG_CORE_PROPS_REL, target: 'docProps/core.xml' },
    { type: `${RT_BASE}/extended-properties`, target: 'docProps/app.xml' },
  ];
  const preserved = (protocol.packageRelationships || []).filter(
    (rel) => rel.targetMode !== 'External' && written.has(rel.target.replace(/^\//, ''))
  );
  const usedIds = new Set(preserved.map((rel) => rel.id));
  let nextIdNum = 0;
  const nextId = (): string => {
    do {
      nextIdNum += 1;
    } while (usedIds.has(`rId${nextIdNum}`));
    return `rId${nextIdNum}`;
  };
  let rels = '';
  for (const rel of preserved) {
    rels += `  <Relationship Id="${escXml(rel.id)}" Type="${escXml(rel.typeUri ?? relTypeUri(rel.type))}" Target="${escXml(rel.target)}"/>\n`;
  }
  for (const rel of required) {
    if (preserved.some((p) => p.target.replace(/^\//, '') === rel.target)) continue;
    rels += `  <Relationship Id="${nextId()}" Type="${rel.type}" Target="${rel.target}"/>\n`;
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG_REL_NS}">
${rels}</Relationships>`;
}

function passthroughPart(
  protocol: DocxDesignProtocol,
  partPath: string
): DocxPassthroughPart | undefined {
  return (protocol.passthroughParts || []).find((part) => part.path === partPath);
}

function passthroughText(part: DocxPassthroughPart): string {
  if (part.encoding !== 'base64') return part.content;
  const bytes = Buffer.from(part.content, 'base64');
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  const encoding = utf16le ? 'utf-16le' : utf16be ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding)
    .decode(bytes)
    .replace(/^(<\?xml\b[^?]*?\bencoding\s*=\s*)(["'])[^"']+\2/i, '$1"UTF-8"');
}

/**
 * Source core properties with the caller's title: replaces `dc:title`, or adds
 * it when the source had none. Without a title the source is kept as is.
 */
function mergeCoreTitle(coreXml: string, title: string): string {
  if (!title) return coreXml;
  const titleXml = `<dc:title>${sanitizeXmlText(title)}</dc:title>`;
  if (/<dc:title\b[^>]*\/>|<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/.test(coreXml)) {
    return coreXml.replace(/<dc:title\b[^>]*\/>|<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/, titleXml);
  }
  return coreXml.replace(/<\/cp:coreProperties>\s*$/, `${titleXml}</cp:coreProperties>`);
}

function generateDocumentRels(protocol: DocxDesignProtocol): string {
  // Only relationships whose target parts this generator actually writes are
  // carried over — keeping rels for un-emitted parts (settings, webSettings,
  // footnotes, customXml, …) leaves dangling references in the package.
  // Header/footer/image targets are emitted with their source names and are
  // referenced verbatim from rawXml (sectPr, drawings), so their rIds must
  // be preserved; built-in rels get IDs that cannot collide with them.
  const emittedTypes = new Set(['header', 'footer', 'image', 'hyperlink']);
  const passthroughPaths = new Set((protocol.passthroughParts || []).map((part) => part.path));
  const preserved = protocol.relationships.filter(
    (rel) => emittedTypes.has(rel.type) || passthroughPaths.has(relTargetPartPath(rel.target))
  );
  const usedIds = new Set(preserved.map((rel) => rel.id));
  let nextIdNum = 0;
  const nextId = (): string => {
    do {
      nextIdNum += 1;
    } while (usedIds.has(`rId${nextIdNum}`));
    return `rId${nextIdNum}`;
  };

  // Parts this writer generates. A carried source font table brings its own
  // relationship (preserved above).
  const builtIns = [
    { type: 'styles', target: 'styles.xml' },
    { type: 'theme', target: 'theme/theme1.xml' },
    ...(passthroughPaths.has('word/fontTable.xml')
      ? []
      : [{ type: 'fontTable', target: 'fontTable.xml' }]),
    ...(protocol.numbering ? [{ type: 'numbering', target: 'numbering.xml' }] : []),
  ];
  // A generated part keeps the id its source relationship had (when still free),
  // so an unchanged document keeps its relationship ids.
  const builtInIds = builtIns.map((builtIn) => {
    const sourceId = protocol.relationships.find(
      (rel) =>
        rel.type === builtIn.type && relTargetPartPath(rel.target) === `word/${builtIn.target}`
    )?.id;
    if (!sourceId || usedIds.has(sourceId)) return undefined;
    usedIds.add(sourceId);
    return sourceId;
  });

  let rels = '';
  builtIns.forEach((builtIn, i) => {
    rels += `  <Relationship Id="${builtInIds[i] ?? nextId()}" Type="${RT_BASE}/${builtIn.type}" Target="${builtIn.target}"/>\n`;
  });

  for (const rel of preserved) {
    rels += `  <Relationship Id="${rel.id}" Type="${rel.typeUri ?? relTypeUri(rel.type)}" Target="${rel.target}"`;
    if (rel.targetMode) rels += ` TargetMode="${rel.targetMode}"`;
    rels += '/>\n';
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG_REL_NS}">
${rels}</Relationships>`;
}

function generateStyles(protocol: DocxDesignProtocol): string {
  if (protocol.styles.rawXml) return protocol.styles.rawXml;

  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${WML_NS}" xmlns:r="${REL_NS}">`;

  // Doc defaults
  if (protocol.styles.docDefaults) {
    xml += '<w:docDefaults>';
    if (protocol.styles.docDefaults.rPrDefault) {
      xml += '<w:rPrDefault>';
      xml += runPropertiesXml(protocol.styles.docDefaults.rPrDefault);
      xml += '</w:rPrDefault>';
    }
    if (protocol.styles.docDefaults.pPrDefault) {
      xml += '<w:pPrDefault>';
      xml += paragraphPropertiesXml(protocol.styles.docDefaults.pPrDefault);
      xml += '</w:pPrDefault>';
    }
    xml += '</w:docDefaults>';
  }

  // Style definitions
  for (const style of protocol.styles.definitions) {
    if (style.rawXml) {
      xml += style.rawXml;
    } else {
      xml += `<w:style w:type="${escXml(style.type)}" w:styleId="${escXml(style.styleId)}"`;
      if (style.isDefault) xml += ' w:default="1"';
      xml += '>';
      xml += `<w:name w:val="${escXml(style.name)}"/>`;
      if (style.basedOn) xml += `<w:basedOn w:val="${escXml(style.basedOn)}"/>`;
      if (style.next) xml += `<w:next w:val="${escXml(style.next)}"/>`;
      if (style.link) xml += `<w:link w:val="${escXml(style.link)}"/>`;
      if (style.pPr) xml += paragraphPropertiesXml(style.pPr);
      if (style.rPr) xml += runPropertiesXml(style.rPr);
      xml += '</w:style>';
    }
  }

  xml += '</w:styles>';
  return xml;
}

function generateNumbering(protocol: DocxDesignProtocol): string {
  if (!protocol.numbering) return '';
  if (protocol.numbering.rawXml) return protocol.numbering.rawXml;

  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${WML_NS}">`;

  for (const an of protocol.numbering.abstractNums) {
    if (an.rawXml) {
      xml += an.rawXml;
    } else {
      xml += `<w:abstractNum w:abstractNumId="${an.abstractNumId}">`;
      for (const lvl of an.levels) {
        if (lvl.rawXml) {
          xml += lvl.rawXml;
        } else {
          xml += `<w:lvl w:ilvl="${lvl.ilvl}">`;
          if (lvl.start !== undefined) xml += `<w:start w:val="${lvl.start}"/>`;
          xml += `<w:numFmt w:val="${lvl.numFmt}"/>`;
          xml += `<w:lvlText w:val="${escXml(lvl.lvlText)}"/>`;
          if (lvl.jc) xml += `<w:lvlJc w:val="${lvl.jc}"/>`;
          xml += '</w:lvl>';
        }
      }
      xml += '</w:abstractNum>';
    }
  }

  for (const num of protocol.numbering.nums) {
    xml += `<w:num w:numId="${num.numId}"><w:abstractNumId w:val="${num.abstractNumId}"/>`;
    if (num.overrides) {
      for (const ov of num.overrides) {
        xml += `<w:lvlOverride w:ilvl="${ov.ilvl}">`;
        if (ov.startOverride !== undefined) xml += `<w:startOverride w:val="${ov.startOverride}"/>`;
        xml += '</w:lvlOverride>';
      }
    }
    xml += '</w:num>';
  }

  xml += '</w:numbering>';
  return xml;
}

function generateDocument(protocol: DocxDesignProtocol): string {
  // A round-tripped design keeps its source root (namespace declarations and the
  // mc:Ignorable list that verbatim property XML may rely on).
  const sourceRoot =
    protocol.documentElement && /^<w:document\b[^>]*>$/.test(protocol.documentElement)
      ? protocol.documentElement
      : undefined;
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
${sourceRoot ?? DEFAULT_DOCUMENT_ROOT}
<w:body>`;

  // Body content
  for (const block of protocol.body) {
    xml += blockContentXml(block);
  }

  // Section properties (last one goes in body)
  if (protocol.sections.length > 0) {
    xml += sectionPropertiesXml(protocol.sections[protocol.sections.length - 1]);
  }

  xml += '</w:body></w:document>';
  return xml;
}

const DEFAULT_DOCUMENT_ROOT = `<w:document xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="${REL_NS}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:w10="urn:schemas-microsoft-com:office:word" xmlns:w="${WML_NS}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" xmlns:wpi="http://schemas.microsoft.com/office/word/2010/wordprocessingInk" xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" mc:Ignorable="w14 wp14">`;

function generateFontTable(theme: DocxTheme): string {
  const headingFont = resolveLatinFontFamily(theme.majorFont || KYBERION_BRAND_FONT_STACK);
  const bodyFont = theme.minorFont ? resolveLatinFontFamily(theme.minorFont) : 'Times New Roman';
  const eastAsianFont = resolveEastAsianFontFamily(
    theme.majorFont || theme.minorFont || KYBERION_BRAND_FONT_STACK
  );
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:fonts xmlns:w="${WML_NS}" xmlns:r="${REL_NS}">
  <w:font w:name="${headingFont}"><w:panose1 w:val="020F0502020204030204"/><w:charset w:val="00"/><w:family w:val="swiss"/><w:pitch w:val="variable"/></w:font>
  <w:font w:name="${bodyFont}"><w:panose1 w:val="02020603050405020304"/><w:charset w:val="00"/><w:family w:val="roman"/><w:pitch w:val="variable"/></w:font>
  <w:font w:name="${eastAsianFont}"><w:charset w:val="80"/><w:family w:val="modern"/><w:pitch w:val="fixed"/></w:font>
  <w:font w:name="MS Mincho"><w:charset w:val="80"/><w:family w:val="roman"/><w:pitch w:val="variable"/></w:font>
</w:fonts>`;
}

// ─── Main Generation ────────────────────────────────────────

export async function generateNativeDocx(
  protocol: DocxDesignProtocol,
  outputPath: string
): Promise<void> {
  if (!protocol?.body?.length) {
    throw new Error('generateNativeDocx: protocol must have at least one body block');
  }
  const dir = path.dirname(outputPath);
  if (!safeExistsSync(dir)) {
    throw new Error(`generateNativeDocx: output directory does not exist: ${dir}`);
  }
  const zip = new AdmZip();

  // Content types (header/footer overrides are now generated inside the function)
  const hasNumbering = !!protocol.numbering;
  const contentTypes = generateContentTypes(
    hasNumbering,
    protocol.headersFooters,
    protocol.relationships,
    protocol.passthroughParts
  );

  zip.addFile('[Content_Types].xml', Buffer.from(contentTypes, 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(generateGlobalRels(protocol), 'utf8'));

  // Doc props — write the protocol title when present (never a fake placeholder).
  // Source core / app properties (carried as passthrough parts) are kept; only the
  // title the caller set is written into the source core properties.
  const docTitle = String(protocol.source?.title ?? '').trim();
  const sourceCore = passthroughPart(protocol, 'docProps/core.xml');
  const titleXml = docTitle ? `  <dc:title>${sanitizeXmlText(docTitle)}</dc:title>\n` : '';
  zip.addFile(
    'docProps/core.xml',
    sourceCore?.encoding === 'base64' && !docTitle
      ? Buffer.from(sourceCore.content, 'base64')
      : Buffer.from(
          sourceCore
            ? mergeCoreTitle(passthroughText(sourceCore), docTitle)
            : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${titleXml}<dcterms:created xsi:type="dcterms:W3CDTF">${protocol.generatedAt || nowIso()}</dcterms:created>
</cp:coreProperties>`,
          'utf8'
        )
  );

  if (!passthroughPart(protocol, 'docProps/app.xml')) {
    zip.addFile(
      'docProps/app.xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Kyberion Native DOCX Engine</Application>
</Properties>`,
        'utf8'
      )
    );
  }

  // Word parts
  zip.addFile('word/document.xml', Buffer.from(generateDocument(protocol), 'utf8'));
  zip.addFile('word/_rels/document.xml.rels', Buffer.from(generateDocumentRels(protocol), 'utf8'));
  zip.addFile('word/styles.xml', Buffer.from(generateStyles(protocol), 'utf8'));
  // The source font table (carried as a passthrough part) wins over the theme fallback.
  if (!(protocol.passthroughParts || []).some((part) => part.path === 'word/fontTable.xml')) {
    zip.addFile('word/fontTable.xml', Buffer.from(generateFontTable(protocol.theme), 'utf8'));
  }

  // Theme
  const themeColors: Record<string, string> = {};
  for (const [key, val] of Object.entries(protocol.theme.colors)) {
    themeColors[key] = val;
  }
  zip.addFile(
    'word/theme/theme1.xml',
    Buffer.from(protocol.theme.rawXml || generateTheme(themeColors), 'utf8')
  );

  // Numbering
  if (protocol.numbering) {
    zip.addFile('word/numbering.xml', Buffer.from(generateNumbering(protocol), 'utf8'));
  }

  // Headers and Footers
  for (const hf of protocol.headersFooters) {
    const target = protocol.relationships.find((r) => r.id === hf.rId)?.target || `${hf.type}1.xml`;
    if (hf.rawXml) {
      zip.addFile(`word/${target}`, Buffer.from(hf.rawXml, 'utf8'));
    } else {
      const rootTag = hf.type === 'header' ? 'w:hdr' : 'w:ftr';
      let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<${rootTag} xmlns:w="${WML_NS}" xmlns:r="${REL_NS}">`;
      for (const block of hf.content) {
        xml += blockContentXml(block);
      }
      if (hf.content.length === 0) xml += '<w:p/>';
      xml += `</${rootTag}>`;
      zip.addFile(`word/${target}`, Buffer.from(xml, 'utf8'));
    }
  }

  // Passthrough parts (footnotes, settings, customXml, …) verbatim; the source
  // core properties were written above with the caller's title merged in.
  for (const part of protocol.passthroughParts || []) {
    if (part.path === 'docProps/core.xml') continue;
    zip.addFile(
      part.path,
      part.encoding === 'base64'
        ? Buffer.from(part.content, 'base64')
        : Buffer.from(part.content, 'utf8')
    );
  }

  // Embed images from body drawings
  embedImages(protocol.body, protocol.relationships, zip);

  // Write ZIP
  zip.writeZip(outputPath);
}

/**
 * Walk body blocks, find drawings with imageData, and add them to the ZIP.
 */
function embedImages(
  blocks: DocxBlockContent[],
  relationships: DocxDesignProtocol['relationships'],
  zip: AdmZip
): void {
  const imageRels = new Map<string, string>();
  for (const rel of relationships) {
    if (rel.type === 'image') {
      imageRels.set(rel.id, rel.target);
    }
  }

  // Every paragraph, including those in tables, content controls and custom markup.
  for (const paragraph of docxBlockParagraphs(blocks)) {
    for (const run of docxParagraphRuns(paragraph.content)) {
      for (const c of run.content) {
        if (c.type !== 'drawing' || !c.drawing.imageRId) continue;
        const target = imageRels.get(c.drawing.imageRId);
        if (target && c.drawing.imageData) {
          zip.addFile(`word/${target}`, Buffer.from(c.drawing.imageData, 'base64'));
        } else if (target && c.drawing.imagePath && safeExistsSync(c.drawing.imagePath)) {
          zip.addFile(
            `word/${target}`,
            safeReadFile(c.drawing.imagePath, { encoding: null }) as Buffer
          );
        }
      }
    }
  }
}
