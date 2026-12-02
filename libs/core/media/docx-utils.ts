/**
 * DOCX Design Protocol Extractor
 * Extracts a DocxDesignProtocol ADF from a .docx file using JSZip.
 * Follows the same architecture pattern as xlsx-utils.ts and pptx-utils.ts.
 */
import JSZip from 'jszip';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeReadFile, safeWriteFile } from '../secure-io.js';
import { nowIso } from '../foundation/time.js';
import { decodeEntities } from '../foundation/text-escaping.js';
import {
  cleanDocxText,
  docxElementInner,
  findDocxElements,
  listDocxChildElements,
  normalizeSymChar,
  scrapeOmmlText,
  scrapeVerbatimText,
} from './docx-xml.js';
import type {
  DocxDesignProtocol,
  DocxTheme,
  DocxStyleDef,
  DocxBlockContent,
  DocxParagraph,
  DocxParagraphContent,
  DocxParagraphProperties,
  DocxRun,
  DocxRunContent,
  DocxRunProperties,
  DocxBorderEdge,
  DocxTable,
  DocxTableRow,
  DocxTableCellItem,
  DocxTableRowItem,
  DocxSdtParts,
  DocxTagWrapperParts,
  DocxTagWrapperKind,
  DocxTextbox,
  DocxRelationship,
  DocxRevisionKind,
  DocxTableProperties,
  DocxTableCellProperties,
  DocxSectionProperties,
  DocxHeaderFooter,
  DocxDrawing,
  DocxAbstractNum,
  DocxNum,
  DocxPassthroughPart,
  DocxRevision,
} from '../contracts/docx-protocol.js';
import {
  docxBlockParagraphs,
  docxParagraphRuns,
  docxPropsSignature,
} from '../contracts/docx-protocol.js';
import { sha256Hex } from '../foundation/hash.js';

// ─── XML Helpers ────────────────────────────────────────────

function getAttrExact(xml: string, prefix: string, attr: string): string | undefined {
  const re = new RegExp(`${prefix}:${attr}="([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

function getSimpleAttr(xml: string, attr: string): string | undefined {
  const re = new RegExp(`${attr}="([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

function getTagFull(xml: string, tag: string): string | undefined {
  const patterns = [
    new RegExp(`<(?:w:)?${tag}(?:\\s[^>]*)?\\/?>(?:[\\s\\S]*?<\\/(?:w:)?${tag}>)?`, 'i'),
    new RegExp(`<${tag}(?:\\s[^>]*)?\\/?>(?:[\\s\\S]*?<\\/${tag}>)?`, 'i'),
  ];
  for (const re of patterns) {
    const m = xml.match(re);
    if (m) return m[0];
  }
  return undefined;
}

function getAllTagsNS(xml: string, ns: string, tag: string): string[] {
  const results: string[] = [];
  const re = new RegExp(`<${ns}:${tag}(?:\\s[^>]*)?\\/?>(?:[\\s\\S]*?<\\/${ns}:${tag}>)?`, 'gi');
  let m;
  while ((m = re.exec(xml)) !== null) {
    results.push(m[0]);
  }
  return results;
}

const getChildElements = listDocxChildElements;
const innerOf = docxElementInner;

function getTagContentNS(xml: string, ns: string, tag: string): string | undefined {
  // The lookahead keeps <w:rPr> from matching <w:rPrChange>, <w:tbl> from <w:tblPr>, …
  const re = new RegExp(`<${ns}:${tag}(?=[\\s>])[^>]*>([\\s\\S]*?)<\\/${ns}:${tag}>`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

function getBoolTag(xml: string, tag: string): boolean | undefined {
  // w:tag/> means true, w:tag w:val="0" means false
  const re = new RegExp(`<w:${tag}(?:\\s[^>]*)?\\/?>`, 'i');
  if (!re.test(xml)) return undefined;
  const valMatch = xml.match(new RegExp(`<w:${tag}(?=[\\s/>])[^>]*w:val="([^"]*)"`, 'i'));
  if (valMatch) return valMatch[1] !== '0' && valMatch[1] !== 'false';
  return true;
}

function getValTag(xml: string, tag: string): string | undefined {
  // The lookahead keeps <w:sz> from matching <w:szCs>, <w:b> from <w:bCs>, …
  const re = new RegExp(`<w:${tag}(?=[\\s/>])[^>]*w:val="([^"]*)"`, 'i');
  const m = xml.match(re);
  return m ? m[1] : undefined;
}

function getNumValTag(xml: string, tag: string): number | undefined {
  const val = getValTag(xml, tag);
  return val !== undefined ? parseInt(val, 10) : undefined;
}

// ─── Theme Extraction ───────────────────────────────────────

function extractTheme(themeXml: string): DocxTheme {
  const colors: Record<string, string> = {};
  const colorMap = [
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
  for (const name of colorMap) {
    const tagContent = getTagContentNS(themeXml, 'a', name);
    if (tagContent) {
      const srgb = getSimpleAttr(tagContent, 'lastClr') || getSimpleAttr(tagContent, 'val');
      if (srgb) colors[name] = srgb;
    }
  }

  const majorFontMatch = themeXml.match(/<a:majorFont[\s\S]*?<a:latin[^>]*typeface="([^"]*)"/);
  const minorFontMatch = themeXml.match(/<a:minorFont[\s\S]*?<a:latin[^>]*typeface="([^"]*)"/);

  return {
    name: getSimpleAttr(themeXml, 'name'),
    colors,
    majorFont: majorFontMatch?.[1],
    minorFont: minorFontMatch?.[1],
    rawXml: themeXml,
  };
}

// ─── Style Extraction ───────────────────────────────────────

/**
 * Inner XML of the first `name` child of an element (`<w:r>…`) or of a bare
 * fragment of children (the inside of a pPr). Depth-aware, so a nested
 * <w:pPr> inside <w:pPrChange> never cuts the outer block short.
 */
function childInner(xml: string, name: string): string | undefined {
  let kid = getChildElements(xml, [name])[0];
  if (!kid) {
    // Descend only when the fragment is exactly one element (<w:r>…</w:r>, <w:style>…).
    const root = xml.match(/^\s*<([A-Za-z][\w.-]*(?::[\w.-]+)?)/)?.[1];
    const only = root ? getChildElements(xml, [root]) : [];
    if (only.length === 1 && only[0].xml.length === xml.trim().length) {
      kid = getChildElements(innerOf(only[0].xml), [name])[0];
    }
  }
  return kid ? innerOf(kid.xml) : undefined;
}

/**
 * Children of a property block without its `*Change` element. The change holds the
 * previous properties (a nested pPr / rPr / …), which must not be read as current
 * values; the source XML keeps it, so it still round-trips.
 */
function currentPropsXml(inner: string): string {
  return getChildElements(inner)
    .filter((child) => !/Change$/.test(child.name))
    .map((child) => child.xml)
    .join('');
}

function extractRunProperties(xml: string): DocxRunProperties | undefined {
  const rawRPr = childInner(xml, 'w:rPr');
  if (!rawRPr) return undefined;
  const rPrXml = currentPropsXml(rawRPr);

  const rPr: DocxRunProperties = {};

  rPr.rStyle = getValTag(rPrXml, 'rStyle');

  // Fonts
  const rFontsTag = getTagFull(rPrXml, 'rFonts');
  if (rFontsTag) {
    rPr.rFonts = {
      ascii: getAttrExact(rFontsTag, 'w', 'ascii'),
      hAnsi: getAttrExact(rFontsTag, 'w', 'hAnsi'),
      eastAsia: getAttrExact(rFontsTag, 'w', 'eastAsia'),
      cs: getAttrExact(rFontsTag, 'w', 'cs'),
      hint: getAttrExact(rFontsTag, 'w', 'hint'),
      asciiTheme: getAttrExact(rFontsTag, 'w', 'asciiTheme'),
      hAnsiTheme: getAttrExact(rFontsTag, 'w', 'hAnsiTheme'),
      eastAsiaTheme: getAttrExact(rFontsTag, 'w', 'eastAsiaTheme'),
      cstheme: getAttrExact(rFontsTag, 'w', 'cstheme'),
    };
  }

  rPr.bold = getBoolTag(rPrXml, 'b');
  rPr.italic = getBoolTag(rPrXml, 'i');
  rPr.strike = getBoolTag(rPrXml, 'strike');
  rPr.dstrike = getBoolTag(rPrXml, 'dstrike');

  const uVal = getValTag(rPrXml, 'u');
  if (uVal) rPr.underline = uVal;

  const colorVal = getValTag(rPrXml, 'color');
  if (colorVal) {
    rPr.color = { val: colorVal };
    const themeColor = rPrXml.match(/<w:color[^>]*w:themeColor="([^"]*)"/i);
    if (themeColor) rPr.color.theme = themeColor[1];
  }

  rPr.sz = getNumValTag(rPrXml, 'sz');
  rPr.szCs = getNumValTag(rPrXml, 'szCs');
  rPr.highlight = getValTag(rPrXml, 'highlight');
  rPr.vertAlign = getValTag(rPrXml, 'vertAlign');
  rPr.spacing = getNumValTag(rPrXml, 'spacing');
  rPr.outline = getBoolTag(rPrXml, 'outline');
  rPr.shadow = getBoolTag(rPrXml, 'shadow');
  rPr.vanish = getBoolTag(rPrXml, 'vanish');

  // Shading
  const shdTag = getTagFull(rPrXml, 'shd');
  if (shdTag) {
    rPr.shd = {
      val: getAttrExact(shdTag, 'w', 'val'),
      color: getAttrExact(shdTag, 'w', 'color'),
      fill: getAttrExact(shdTag, 'w', 'fill'),
    };
  }

  const langTag = getTagFull(rPrXml, 'lang');
  if (langTag) {
    rPr.lang = {
      val: getAttrExact(langTag, 'w', 'val'),
      eastAsia: getAttrExact(langTag, 'w', 'eastAsia'),
      bidi: getAttrExact(langTag, 'w', 'bidi'),
    };
  }

  // Clean up undefined fields, then keep the source XML for lossless re-emission
  return withRaw(cleanObj(rPr), rawRPr) as DocxRunProperties;
}

/** Attach the source XML and the fingerprint of the structured fields (see docx-protocol). */
function withRaw<T extends object>(
  props: T,
  rawXml: string
): T & { rawXml: string; rawSig: string } {
  return { ...props, rawXml, rawSig: docxPropsSignature(props) };
}

function extractBorderEdge(xml: string): DocxBorderEdge | undefined {
  if (!xml) return undefined;
  const edge: DocxBorderEdge = {
    val: getAttrExact(xml, 'w', 'val'),
    sz: (() => {
      const v = getAttrExact(xml, 'w', 'sz');
      return v ? parseInt(v, 10) : undefined;
    })(),
    space: (() => {
      const v = getAttrExact(xml, 'w', 'space');
      return v ? parseInt(v, 10) : undefined;
    })(),
    color: getAttrExact(xml, 'w', 'color'),
  };
  return cleanObj(edge) as DocxBorderEdge;
}

function extractParagraphProperties(xml: string): DocxParagraphProperties | undefined {
  const rawPPr = childInner(xml, 'w:pPr');
  if (!rawPPr) return undefined;
  const pPrXml = currentPropsXml(rawPPr);

  const pPr: DocxParagraphProperties = {};

  pPr.pStyle = getValTag(pPrXml, 'pStyle');
  pPr.jc = getValTag(pPrXml, 'jc');

  // Indentation
  const indTag = getTagFull(pPrXml, 'ind');
  if (indTag) {
    pPr.ind = {
      left: (() => {
        const v = getAttrExact(indTag, 'w', 'left');
        return v ? parseInt(v, 10) : undefined;
      })(),
      right: (() => {
        const v = getAttrExact(indTag, 'w', 'right');
        return v ? parseInt(v, 10) : undefined;
      })(),
      firstLine: (() => {
        const v = getAttrExact(indTag, 'w', 'firstLine');
        return v ? parseInt(v, 10) : undefined;
      })(),
      hanging: (() => {
        const v = getAttrExact(indTag, 'w', 'hanging');
        return v ? parseInt(v, 10) : undefined;
      })(),
      leftChars: intAttr(indTag, 'leftChars'),
      rightChars: intAttr(indTag, 'rightChars'),
      firstLineChars: intAttr(indTag, 'firstLineChars'),
      hangingChars: intAttr(indTag, 'hangingChars'),
    };
  }

  // Spacing
  const spacingTag = getTagFull(pPrXml, 'spacing');
  if (spacingTag) {
    pPr.spacing = {
      before: (() => {
        const v = getAttrExact(spacingTag, 'w', 'before');
        return v ? parseInt(v, 10) : undefined;
      })(),
      after: (() => {
        const v = getAttrExact(spacingTag, 'w', 'after');
        return v ? parseInt(v, 10) : undefined;
      })(),
      line: (() => {
        const v = getAttrExact(spacingTag, 'w', 'line');
        return v ? parseInt(v, 10) : undefined;
      })(),
      lineRule: getAttrExact(spacingTag, 'w', 'lineRule'),
      beforeLines: intAttr(spacingTag, 'beforeLines'),
      afterLines: intAttr(spacingTag, 'afterLines'),
      beforeAutospacing: boolAttr(spacingTag, 'beforeAutospacing'),
      afterAutospacing: boolAttr(spacingTag, 'afterAutospacing'),
    };
  }

  // Numbering
  const numPrXml = getTagContentNS(pPrXml, 'w', 'numPr');
  if (numPrXml) {
    const ilvl = getNumValTag(numPrXml, 'ilvl');
    const numId = getNumValTag(numPrXml, 'numId');
    if (ilvl !== undefined && numId !== undefined) {
      pPr.numPr = { ilvl, numId };
    }
  }

  // Borders
  const pBdrXml = getTagContentNS(pPrXml, 'w', 'pBdr');
  if (pBdrXml) {
    pPr.pBdr = {};
    for (const side of ['top', 'bottom', 'left', 'right', 'between'] as const) {
      const sideTag = getTagFull(pBdrXml, side);
      if (sideTag) pPr.pBdr[side] = extractBorderEdge(sideTag);
    }
  }

  // Shading
  const shdTag = getTagFull(pPrXml, 'shd');
  if (shdTag) {
    pPr.shd = {
      val: getAttrExact(shdTag, 'w', 'val'),
      color: getAttrExact(shdTag, 'w', 'color'),
      fill: getAttrExact(shdTag, 'w', 'fill'),
    };
  }

  pPr.keepNext = getBoolTag(pPrXml, 'keepNext');
  pPr.keepLines = getBoolTag(pPrXml, 'keepLines');
  pPr.pageBreakBefore = getBoolTag(pPrXml, 'pageBreakBefore');
  pPr.widowControl = getBoolTag(pPrXml, 'widowControl');
  pPr.outlineLevel = getNumValTag(pPrXml, 'outlineLvl');

  // Default run properties within paragraph
  pPr.rPr = extractRunProperties(pPrXml);

  // Section properties (multi-section: intermediate section breaks live inside pPr)
  // Depth-aware: a sectPrChange nests another <w:sectPr>.
  const sectPrXml = getChildElements(pPrXml, ['w:sectPr'])[0]?.xml;
  if (sectPrXml) {
    pPr.sectPr = extractSectionProperties(sectPrXml);
  }

  return withRaw(cleanObj(pPr), rawPPr) as DocxParagraphProperties;
}

function intAttr(tagXml: string, attr: string): number | undefined {
  const v = getAttrExact(tagXml, 'w', attr);
  return v !== undefined && v !== '' ? parseInt(v, 10) : undefined;
}

function boolAttr(tagXml: string, attr: string): boolean | undefined {
  const v = getAttrExact(tagXml, 'w', attr);
  return v === undefined ? undefined : v !== '0' && v !== 'false' && v !== 'off';
}

// ─── Run Content Extraction ─────────────────────────────────

function extractDrawing(drawingXml: string): DocxDrawing {
  const isInline = drawingXml.includes('<wp:inline');
  const drawing: DocxDrawing = {
    type: isInline ? 'inline' : 'anchor',
    rawXml: drawingXml,
  };

  // Extent
  const extentTag = drawingXml.match(/<wp:extent[^>]*cx="(\d+)"[^>]*cy="(\d+)"/);
  if (extentTag) {
    drawing.extent = { cx: parseInt(extentTag[1], 10), cy: parseInt(extentTag[2], 10) };
  }

  // DocPr
  const docPrMatch = drawingXml.match(/<wp:docPr[^>]*id="(\d+)"[^>]*name="([^"]*)"/);
  if (docPrMatch) {
    drawing.name = docPrMatch[2];
  }
  const descrMatch = drawingXml.match(/<wp:docPr[^>]*descr="([^"]*)"/);
  if (descrMatch) drawing.description = descrMatch[1];

  // Image reference
  const embedMatch = drawingXml.match(/r:embed="([^"]*)"/);
  if (embedMatch) drawing.imageRId = embedMatch[1];

  // Anchor position
  if (!isInline) {
    drawing.behindDoc = drawingXml.includes('behindDoc="1"');
    const posHMatch = drawingXml.match(
      /<wp:positionH[^>]*relativeFrom="([^"]*)"[\s\S]*?<wp:posOffset>(-?\d+)<\/wp:posOffset>/
    );
    if (posHMatch)
      drawing.positionH = { relativeFrom: posHMatch[1], offset: parseInt(posHMatch[2], 10) };
    const posVMatch = drawingXml.match(
      /<wp:positionV[^>]*relativeFrom="([^"]*)"[\s\S]*?<wp:posOffset>(-?\d+)<\/wp:posOffset>/
    );
    if (posVMatch)
      drawing.positionV = { relativeFrom: posVMatch[1], offset: parseInt(posVMatch[2], 10) };
  }

  return drawing;
}

type DocxTextboxShape = Extract<DocxRunContent, { type: 'textbox' }>;

const TXBX_END = '</w:txbxContent>';

/**
 * A run child holding text frames (`w:txbxContent` in a VML `v:textbox`, a
 * DrawingML `wps:txbx`, either side of `mc:AlternateContent`) as a `textbox`:
 * the shape XML around the frames verbatim, each frame's content editable. A
 * frame inside `mc:Fallback` is marked `fallback`; when the fallback frames
 * match the chosen ones one for one (same text), each mirrors its counterpart.
 */
function extractTextboxShape(xml: string): DocxTextboxShape | undefined {
  const frames = findDocxElements(xml, ['w:txbxContent']).filter((frame) =>
    xml.startsWith(TXBX_END, frame.end - TXBX_END.length)
  );
  if (frames.length === 0) return undefined;
  const fallbackRanges = findDocxElements(xml, ['mc:Fallback']);
  const shapeXml: string[] = [];
  const textboxes: DocxTextbox[] = [];
  const inners: string[] = [];
  let from = 0;
  for (const frame of frames) {
    const contentStart = xml.indexOf('>', frame.start) + 1;
    const contentEnd = frame.end - TXBX_END.length;
    shapeXml.push(xml.slice(from, contentStart));
    const inner = xml.slice(contentStart, contentEnd);
    inners.push(inner);
    const fallback = fallbackRanges.some(
      (range) => frame.start > range.start && frame.end <= range.end
    );
    textboxes.push({ content: extractBlockContent(inner), ...(fallback ? { fallback } : {}) });
    from = contentEnd;
  }
  shapeXml.push(xml.slice(from));

  const chosen = textboxes.flatMap((textbox, i) => (textbox.fallback ? [] : [i]));
  const fallbacks = textboxes.flatMap((textbox, i) => (textbox.fallback ? [i] : []));
  if (chosen.length === fallbacks.length) {
    fallbacks.forEach((fallbackIndex, j) => {
      const chosenIndex = chosen[j];
      if (scrapeVerbatimText(inners[fallbackIndex]) === scrapeVerbatimText(inners[chosenIndex])) {
        textboxes[fallbackIndex].mirrorOf = chosenIndex;
      }
    });
  }
  textboxes.forEach((textbox, i) => sealTextbox(textbox, inners[i]));
  return { type: 'textbox', shapeXml, textboxes };
}

/** Record a frame's source XML and the fingerprint of its content (see docxRawIsCurrent). */
function sealTextbox(textbox: DocxTextbox, rawXml = textbox.rawXml): void {
  textbox.rawXml = rawXml;
  textbox.rawSig = docxPropsSignature(textbox);
}

/**
 * Re-fingerprint every text frame after pictures were attached (`imageData` /
 * `imagePath` are added to drawings after extraction), so an untouched frame
 * still counts as unchanged.
 */
function resealTextboxes(blocks: DocxBlockContent[]): void {
  for (const paragraph of docxBlockParagraphs(blocks)) {
    for (const run of docxParagraphRuns(paragraph.content)) {
      for (const c of run.content) {
        if (c.type === 'textbox') for (const textbox of c.textboxes) sealTextbox(textbox);
      }
    }
  }
}

/** Attribute names (qualified) on an element's start tag. */
function startTagAttrNames(elementXml: string): string[] {
  const startTag = elementXml.match(/^<[^>]*>/)?.[0] ?? '';
  return [...startTag.matchAll(/\s([\w.-]+(?::[\w.-]+)?)=/g)].map((m) => m[1]);
}

/**
 * True when the element has no children and only `allowed` attributes, i.e. the
 * structured form re-renders it exactly. Anything richer is kept verbatim.
 */
function isPlainElement(elementXml: string, allowed: readonly string[] = []): boolean {
  if (innerOf(elementXml) !== '') return false;
  return startTagAttrNames(elementXml).every((name) => allowed.includes(name));
}

/**
 * Children of a run in document order. The children the model represents become
 * structured content; every other child (VML `w:pict`, `mc:AlternateContent`,
 * `w:object`, `w:ptab`, `w:ruby`, note references, date / page fields, …) — and a
 * modelled element carrying attributes or children the model does not cover — is
 * kept verbatim in place as `rawXml`, so nothing in a run is dropped.
 */
function extractRunContent(runXml: string): DocxRunContent[] {
  const content: DocxRunContent[] = [];
  const raw = (xml: string) => content.push({ type: 'rawXml', xml });
  for (const child of getChildElements(innerOf(runXml))) {
    const { name, xml } = child;
    const shape = name === 'w:rPr' ? undefined : extractTextboxShape(xml);
    if (shape) {
      content.push(shape);
      continue;
    }
    switch (name) {
      case 'w:rPr':
        break;
      case 'w:t': {
        const textMatch = xml.match(/^<w:t(?:\s[^>]*)?>([\s\S]*)<\/w:t>$/);
        if (textMatch || isPlainElement(xml, ['xml:space'])) {
          content.push({ type: 'text', text: cleanDocxText(textMatch ? textMatch[1] : '') });
        } else raw(xml);
        break;
      }
      case 'w:br':
        if (isPlainElement(xml, ['w:type']))
          content.push({ type: 'break', breakType: getAttrExact(xml, 'w', 'type') });
        else raw(xml);
        break;
      case 'w:cr':
      case 'w:tab':
      case 'w:softHyphen':
      case 'w:noBreakHyphen':
        if (isPlainElement(xml)) {
          content.push({
            type:
              name === 'w:cr'
                ? 'cr'
                : name === 'w:tab'
                  ? 'tab'
                  : name === 'w:softHyphen'
                    ? 'softHyphen'
                    : 'noBreakHyphen',
          });
        } else raw(xml);
        break;
      case 'w:drawing':
        content.push({ type: 'drawing', drawing: extractDrawing(innerOf(xml)) });
        break;
      case 'w:fldChar': {
        const fldCharType = getAttrExact(xml, 'w', 'fldCharType');
        if (fldCharType && isPlainElement(xml, ['w:fldCharType']))
          content.push({ type: 'fieldChar', fldCharType });
        else raw(xml);
        break;
      }
      case 'w:instrText':
        content.push({ type: 'instrText', text: cleanDocxText(innerOf(xml)).trim() });
        break;
      // Tracked deletions: kept apart from live text so text readers skip them.
      case 'w:delText':
        content.push({ type: 'delText', text: cleanDocxText(innerOf(xml)) });
        break;
      case 'w:sym': {
        const font = getAttrExact(xml, 'w', 'font') || '';
        const char = normalizeSymChar(getAttrExact(xml, 'w', 'char') || '');
        if (font && char && isPlainElement(xml, ['w:font', 'w:char']))
          content.push({ type: 'sym', font, char });
        else raw(xml);
        break;
      }
      default:
        raw(xml);
    }
  }
  return content;
}

function extractRun(runXml: string): DocxRun {
  return {
    rPr: extractRunProperties(runXml),
    content: extractRunContent(runXml),
  };
}

// ─── Paragraph Extraction ───────────────────────────────────

function extractParagraph(pXml: string): DocxParagraph {
  const pPr = extractParagraphProperties(pXml);
  // Everything but pPr (depth-aware: a pPrChange nests another <w:pPr>)
  return { pPr, content: extractParagraphContent(innerOf(pXml)) };
}

/** Attributes of a revision start tag; unmodelled ones are kept verbatim. */
function extractRevision(elementXml: string): DocxRevision {
  const startTag = elementXml.match(/^<[^>]*>/)?.[0] ?? '';
  const revision: DocxRevision = {};
  const extra: string[] = [];
  for (const m of startTag.matchAll(/\s([\w.-]+(?::[\w.-]+)?)="([^"]*)"/g)) {
    const [whole, name, value] = m;
    if (name === 'w:id') revision.id = value;
    else if (name === 'w:author') revision.author = cleanDocxText(value);
    else if (name === 'w:date') revision.date = value;
    else extra.push(whole.trim());
  }
  if (extra.length) revision.extraAttrs = extra.join(' ');
  return revision;
}

/** `<w:sdtPr>` / `<w:sdtEndPr>` verbatim and the inner XML of `<w:sdtContent>`. */
function splitSdt(sdtXml: string): DocxSdtParts & { contentXml: string } {
  const sdtInner = innerOf(sdtXml);
  const sdtContent = getChildElements(sdtInner, ['w:sdtContent'])[0];
  return {
    sdtPrXml: getChildElements(sdtInner, ['w:sdtPr'])[0]?.xml,
    sdtEndPrXml: getChildElements(sdtInner, ['w:sdtEndPr'])[0]?.xml,
    contentXml: sdtContent ? innerOf(sdtContent.xml) : '',
  };
}

/**
 * Start-tag attributes and the `propsName` element (`w:customXmlPr`, `w:smartTagPr`, `w:fldData`)
 * of a custom-markup wrapper verbatim, plus the XML of the children it wraps.
 */
function splitTagWrapper(
  wrapperXml: string,
  propsName?: string
): DocxTagWrapperParts & { contentXml: string } {
  const attrs = wrapperXml.match(/^<[^\s>/]+\s+([^>]*?)\s*\/?>/)?.[1];
  const children = getChildElements(innerOf(wrapperXml));
  return {
    attrs: attrs || undefined,
    propsXml: children.find((child) => child.name === propsName)?.xml,
    contentXml: children
      .filter((child) => child.name !== propsName)
      .map((child) => child.xml)
      .join(''),
  };
}

const REVISION_ELEMENTS: Readonly<Record<string, DocxRevisionKind>> = {
  'w:ins': 'ins',
  'w:del': 'del',
  'w:moveFrom': 'moveFrom',
  'w:moveTo': 'moveTo',
};

/**
 * Paragraph-level wrappers that keep their start-tag attributes (and properties
 * element, if any) verbatim around editable content.
 */
const TAG_WRAPPERS: Readonly<Record<string, { type: DocxTagWrapperKind; propsName?: string }>> = {
  'w:smartTag': { type: 'smartTag', propsName: 'w:smartTagPr' },
  'w:customXml': { type: 'customXml', propsName: 'w:customXmlPr' },
  'w:fldSimple': { type: 'fldSimple', propsName: 'w:fldData' },
  'w:dir': { type: 'dir' },
  'w:bdo': { type: 'bdo' },
};

/** Attributes of a start tag other than `known`, verbatim (e.g. `w:tooltip`, `w:history`). */
function extraStartTagAttrs(elementXml: string, known: readonly string[]): string | undefined {
  const startTag = elementXml.match(/^<[^>]*>/)?.[0] ?? '';
  const extra = [...startTag.matchAll(/\s([\w.-]+(?::[\w.-]+)?)="[^"]*"/g)]
    .filter((m) => !known.includes(m[1]))
    .map((m) => m[0].trim());
  return extra.length ? extra.join(' ') : undefined;
}

/**
 * Children of a paragraph (or of a run-level revision / content control / custom
 * markup wrapper), in document order. Wrappers are taken depth-aware so they
 * survive with their properties; runs, hyperlinks and bookmarks become structured
 * content; every other child (OMML, `mc:AlternateContent`, …) — and a bookmark or
 * hyperlink richer than the model — is kept verbatim in place as `rawXml`.
 */
function extractParagraphContent(innerXml: string): DocxParagraphContent[] {
  const content: DocxParagraphContent[] = [];
  const raw = (xml: string) => content.push({ type: 'rawXml', xml });
  for (const child of getChildElements(innerXml)) {
    const { name, xml } = child;
    const revisionKind = REVISION_ELEMENTS[name];
    const tagWrapper = TAG_WRAPPERS[name];
    if (name === 'w:pPr') continue;
    if (revisionKind) {
      content.push({
        type: revisionKind,
        revision: extractRevision(xml),
        content: extractParagraphContent(innerOf(xml)),
      });
    } else if (name === 'w:sdt') {
      const { contentXml, ...props } = splitSdt(xml);
      content.push({ type: 'sdt', ...props, content: extractParagraphContent(contentXml) });
    } else if (tagWrapper) {
      const { contentXml, ...props } = splitTagWrapper(xml, tagWrapper.propsName);
      content.push({
        type: tagWrapper.type,
        ...props,
        content: extractParagraphContent(contentXml),
      });
    } else if (name === 'w:r') {
      content.push({ type: 'run', run: extractRun(xml) });
    } else if (name === 'w:br' && isPlainElement(xml, ['w:type'])) {
      // Orphan break directly in the paragraph (WordCraft story).
      const breakType = getAttrExact(xml, 'w', 'type');
      content.push({ type: 'run', run: { content: [{ type: 'break', breakType }] } });
    } else if (name === 'w:cr' && isPlainElement(xml)) {
      content.push({ type: 'run', run: { content: [{ type: 'cr' }] } });
    } else if (name === 'w:hyperlink') {
      const rId = getAttrExact(xml, 'r', 'id');
      const anchor = getAttrExact(xml, 'w', 'anchor');
      const extraAttrs = extraStartTagAttrs(xml, ['r:id', 'w:anchor']);
      content.push({
        type: 'hyperlink',
        hyperlink: {
          rId,
          anchor,
          ...(extraAttrs ? { extraAttrs } : {}),
          content: extractParagraphContent(innerOf(xml)),
        },
      });
    } else if (name === 'w:bookmarkStart' && isPlainElement(xml, ['w:id', 'w:name'])) {
      const id = parseInt(getAttrExact(xml, 'w', 'id') || '0', 10);
      const bookmarkName = getAttrExact(xml, 'w', 'name') || '';
      content.push({ type: 'bookmarkStart', bookmark: { id, name: bookmarkName } });
    } else if (name === 'w:bookmarkEnd' && isPlainElement(xml, ['w:id'])) {
      content.push({ type: 'bookmarkEnd', id: parseInt(getAttrExact(xml, 'w', 'id') || '0', 10) });
    } else {
      // Positioned markers, OMML (`m:oMath` / `m:oMathPara` — markdown scrapes
      // `m:t` separately), `mc:AlternateContent`, and anything unmodelled.
      raw(xml);
    }
  }
  return content;
}

// ─── Table Extraction ───────────────────────────────────────

function extractTableProperties(xml: string): DocxTableProperties | undefined {
  const rawTblPr = childInner(xml, 'w:tblPr');
  if (rawTblPr === undefined) return undefined;
  const tblPrXml = currentPropsXml(rawTblPr);

  const tblPr: DocxTableProperties = {};

  tblPr.tblStyle = getValTag(tblPrXml, 'tblStyle');
  tblPr.jc = getValTag(tblPrXml, 'jc');

  // Table width
  const tblWTag = getTagFull(tblPrXml, 'tblW');
  if (tblWTag) {
    const w = getAttrExact(tblWTag, 'w', 'w');
    const type = getAttrExact(tblWTag, 'w', 'type');
    if (w) tblPr.tblW = { w: parseInt(w, 10), type: type || 'auto' };
  }

  // Borders
  const tblBdrsXml = getTagContentNS(tblPrXml, 'w', 'tblBorders');
  if (tblBdrsXml) {
    const tblBorders: NonNullable<DocxTableProperties['tblBorders']> = {};
    for (const side of ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'] as const) {
      const sideTag = getTagFull(tblBdrsXml, side);
      if (sideTag) tblBorders[side] = extractBorderEdge(sideTag);
    }
    tblPr.tblBorders = tblBorders;
  }

  return withRaw(cleanObj(tblPr), `<w:tblPr>${rawTblPr}</w:tblPr>`) as DocxTableProperties;
}

function extractTableCellProperties(xml: string): DocxTableCellProperties | undefined {
  const rawTcPr = childInner(xml, 'w:tcPr');
  if (rawTcPr === undefined) return undefined;
  const tcPrXml = currentPropsXml(rawTcPr);

  const tcPr: DocxTableCellProperties = {};

  // Cell width
  const tcWTag = getTagFull(tcPrXml, 'tcW');
  if (tcWTag) {
    const w = getAttrExact(tcWTag, 'w', 'w');
    const type = getAttrExact(tcWTag, 'w', 'type');
    if (w) tcPr.tcW = { w: parseInt(w, 10), type: type || 'dxa' };
  }

  // Vertical merge
  const vMergeTag = getTagFull(tcPrXml, 'vMerge');
  if (vMergeTag) {
    const val = getAttrExact(vMergeTag, 'w', 'val');
    tcPr.vMerge = val === 'restart' ? 'restart' : 'continue';
  }

  // Grid span
  const gridSpan = getNumValTag(tcPrXml, 'gridSpan');
  if (gridSpan) tcPr.gridSpan = gridSpan;

  // Shading
  const shdTag = getTagFull(tcPrXml, 'shd');
  if (shdTag) {
    tcPr.shd = {
      val: getAttrExact(shdTag, 'w', 'val'),
      color: getAttrExact(shdTag, 'w', 'color'),
      fill: getAttrExact(shdTag, 'w', 'fill'),
    };
  }

  tcPr.vAlign = getValTag(tcPrXml, 'vAlign');

  // Cell borders
  const tcBdrsXml = getTagContentNS(tcPrXml, 'w', 'tcBorders');
  if (tcBdrsXml) {
    tcPr.tcBorders = {};
    for (const side of ['top', 'left', 'bottom', 'right'] as const) {
      const sideTag = getTagFull(tcBdrsXml, side);
      if (sideTag) tcPr.tcBorders[side] = extractBorderEdge(sideTag);
    }
  }

  return withRaw(cleanObj(tcPr), `<w:tcPr>${rawTcPr}</w:tcPr>`) as DocxTableCellProperties;
}

function extractTableRowProperties(trInner: string): DocxTableRow['trPr'] {
  const rawTrPr = childInner(trInner, 'w:trPr');
  if (rawTrPr === undefined) return undefined;
  const trPrXml = currentPropsXml(rawTrPr);
  const trPr: NonNullable<DocxTableRow['trPr']> = {};
  const trHeightTag = getTagFull(trPrXml, 'trHeight');
  if (trHeightTag) {
    const val = getAttrExact(trHeightTag, 'w', 'val');
    const hRule = getAttrExact(trHeightTag, 'w', 'hRule');
    if (val) trPr.trHeight = { val: parseInt(val, 10), hRule };
  }
  trPr.tblHeader = getBoolTag(trPrXml, 'tblHeader');
  trPr.cantSplit = getBoolTag(trPrXml, 'cantSplit');
  return withRaw(cleanObj(trPr), `<w:trPr>${rawTrPr}</w:trPr>`);
}

/**
 * Rows of a table (or of a row-level content control / custom markup). Wrappers
 * keep their properties verbatim and their rows editable; anything else between
 * rows (bookmarks, comment / permission / revision range markers, …) is kept in
 * place as `rawXml`. `skip` names the container's own property children.
 */
function extractRowItems(xml: string, skip: readonly string[] = []): DocxTableRowItem[] {
  const items: DocxTableRowItem[] = [];
  for (const child of getChildElements(xml)) {
    if (skip.includes(child.name)) continue;
    if (child.name === 'w:sdt') {
      const { contentXml, ...props } = splitSdt(child.xml);
      items.push({ type: 'sdt', ...props, rows: extractRowItems(contentXml) });
    } else if (child.name === 'w:customXml') {
      const { contentXml, ...props } = splitTagWrapper(child.xml, 'w:customXmlPr');
      items.push({ type: 'customXml', ...props, rows: extractRowItems(contentXml) });
    } else if (child.name === 'w:tr') {
      const trInner = innerOf(child.xml);
      const tblPrExXml = getChildElements(trInner, ['w:tblPrEx'])[0]?.xml;
      items.push({
        ...(tblPrExXml ? { tblPrExXml } : {}),
        trPr: extractTableRowProperties(trInner),
        cells: extractCellItems(trInner, ['w:tblPrEx', 'w:trPr']),
      });
    } else {
      items.push({ type: 'rawXml', xml: child.xml });
    }
  }
  return items;
}

/**
 * Cells of a row (or of a cell-level content control / custom markup); markers
 * between cells are kept in place as `rawXml`.
 */
function extractCellItems(xml: string, skip: readonly string[] = []): DocxTableCellItem[] {
  const items: DocxTableCellItem[] = [];
  for (const child of getChildElements(xml)) {
    if (skip.includes(child.name)) continue;
    if (child.name === 'w:sdt') {
      const { contentXml, ...props } = splitSdt(child.xml);
      items.push({ type: 'sdt', ...props, cells: extractCellItems(contentXml) });
    } else if (child.name === 'w:customXml') {
      const { contentXml, ...props } = splitTagWrapper(child.xml, 'w:customXmlPr');
      items.push({ type: 'customXml', ...props, cells: extractCellItems(contentXml) });
    } else if (child.name === 'w:tc') {
      const tcPr = extractTableCellProperties(innerOf(child.xml));
      items.push({ tcPr, content: extractBlockContent(child.xml) });
    } else {
      items.push({ type: 'rawXml', xml: child.xml });
    }
  }
  return items;
}

function extractTable(tblXml: string): DocxTable {
  // Only direct children of this <w:tbl>: a table nested in a cell keeps its own
  // grid, rows and properties instead of being flattened into the outer table.
  const tblInner = innerOf(tblXml);
  const tblPr = extractTableProperties(tblInner);

  // Table grid (column widths)
  const tblGrid: number[] = [];
  const gridXml = getChildElements(tblInner, ['w:tblGrid'])[0]?.xml ?? '';
  for (const gc of getChildElements(innerOf(gridXml), ['w:gridCol'])) {
    const w = getAttrExact(gc.xml, 'w', 'w');
    tblGrid.push(w ? parseInt(w, 10) : 0);
  }

  return { tblPr, tblGrid, rows: extractRowItems(tblInner, ['w:tblPr', 'w:tblGrid']) };
}

// ─── Block Content Extraction ───────────────────────────────

/** Block containers whose children are paragraphs / tables (descended into automatically). */
const BLOCK_CONTAINERS = ['w:body', 'w:hdr', 'w:ftr', 'w:tc'];

/** Property children of block containers (body section, cell properties) — not content. */
const BLOCK_CONTAINER_PROPS = ['w:sectPr', 'w:tcPr'];

/**
 * Positioned markers: (mostly empty) elements whose place in the text matters —
 * move / custom-XML revision ranges, comment ranges, editing permissions and
 * proofing marks. Kept verbatim where they occur, in paragraphs and between blocks.
 */
const POSITION_MARKERS = [
  'w:moveFromRangeStart',
  'w:moveFromRangeEnd',
  'w:moveToRangeStart',
  'w:moveToRangeEnd',
  'w:customXmlInsRangeStart',
  'w:customXmlInsRangeEnd',
  'w:customXmlDelRangeStart',
  'w:customXmlDelRangeEnd',
  'w:customXmlMoveFromRangeStart',
  'w:customXmlMoveFromRangeEnd',
  'w:customXmlMoveToRangeStart',
  'w:customXmlMoveToRangeEnd',
  'w:commentRangeStart',
  'w:commentRangeEnd',
  'w:permStart',
  'w:permEnd',
  'w:proofErr',
];

/**
 * Between blocks a bookmark is a positioned marker too; inside a paragraph it keeps
 * its structured `bookmarkStart` / `bookmarkEnd` form.
 */
const BLOCK_MARKERS = [...POSITION_MARKERS, 'w:bookmarkStart', 'w:bookmarkEnd'];

function extractBlockContent(xml: string): DocxBlockContent[] {
  const content: DocxBlockContent[] = [];

  // A whole container element (a cell, a header part) is unwrapped first.
  const wrapper = getChildElements(xml, BLOCK_CONTAINERS);
  const blocksXml = wrapper.length === 1 ? innerOf(wrapper[0].xml) : xml;

  // Direct-child paragraphs, tables, and display OMML (`m:oMathPara`). Depth-aware,
  // so a table nested in a cell stays inside that cell.
  const bodyChildHandlers: Record<string, (fullMatch: string) => void> = {
    // Content control: properties verbatim, the content stays editable blocks.
    'w:sdt': (fullMatch) => {
      const { contentXml, ...props } = splitSdt(fullMatch);
      content.push({ type: 'sdt', ...props, content: extractBlockContent(contentXml) });
    },
    'w:customXml': (fullMatch) => {
      const { contentXml, ...props } = splitTagWrapper(fullMatch, 'w:customXmlPr');
      content.push({ type: 'customXml', ...props, content: extractBlockContent(contentXml) });
    },
    'w:p': (fullMatch) => {
      content.push({ type: 'paragraph', paragraph: extractParagraph(fullMatch) });
    },
    'w:tbl': (fullMatch) => {
      content.push({ type: 'table', table: extractTable(fullMatch) });
    },
    'm:oMathPara': (fullMatch) => {
      content.push({ type: 'rawXml', xml: fullMatch });
    },
  };
  // A revision wrapping whole paragraphs / tables. One that wraps something else
  // (runs directly in the body) is kept verbatim rather than dropped.
  for (const [name, kind] of Object.entries(REVISION_ELEMENTS)) {
    bodyChildHandlers[name] = (fullMatch) => {
      const inner = innerOf(fullMatch);
      const blocks = extractBlockContent(inner);
      if (blocks.length === 0 && getChildElements(inner).length > 0) {
        content.push({ type: 'rawXml', xml: fullMatch });
      } else {
        content.push({ type: kind, revision: extractRevision(fullMatch), content: blocks });
      }
    };
  }
  for (const marker of BLOCK_MARKERS) {
    bodyChildHandlers[marker] = (fullMatch) => content.push({ type: 'rawXml', xml: fullMatch });
  }
  for (const child of getChildElements(blocksXml)) {
    const handler = bodyChildHandlers[child.name];
    if (handler) handler(child.xml);
    // Anything else between blocks (`w:altChunk`, `mc:AlternateContent`, …) is kept
    // in place; the container's own properties are captured elsewhere.
    else if (!BLOCK_CONTAINER_PROPS.includes(child.name)) {
      content.push({ type: 'rawXml', xml: child.xml });
    }
  }

  return content;
}

// ─── Section Properties Extraction ──────────────────────────

function extractSectionProperties(sectPrXml: string): DocxSectionProperties {
  // Field reads skip sectPrChange (it nests the previous <w:sectPr>); rawXml keeps it.
  const xml = currentPropsXml(innerOf(sectPrXml));
  const sectPr: DocxSectionProperties = {};

  // Page size
  const pgSzTag = getTagFull(xml, 'pgSz');
  if (pgSzTag) {
    const w = getAttrExact(pgSzTag, 'w', 'w');
    const h = getAttrExact(pgSzTag, 'w', 'h');
    const orient = getAttrExact(pgSzTag, 'w', 'orient');
    if (w && h) {
      sectPr.pgSz = {
        w: parseInt(w, 10),
        h: parseInt(h, 10),
        orient,
      };
    }
  }

  // Page margins
  const pgMarTag = getTagFull(xml, 'pgMar');
  if (pgMarTag) {
    sectPr.pgMar = {
      top: parseInt(getAttrExact(pgMarTag, 'w', 'top') || '1440', 10),
      right: parseInt(getAttrExact(pgMarTag, 'w', 'right') || '1440', 10),
      bottom: parseInt(getAttrExact(pgMarTag, 'w', 'bottom') || '1440', 10),
      left: parseInt(getAttrExact(pgMarTag, 'w', 'left') || '1440', 10),
      header: parseInt(getAttrExact(pgMarTag, 'w', 'header') || '720', 10),
      footer: parseInt(getAttrExact(pgMarTag, 'w', 'footer') || '720', 10),
      gutter: (() => {
        const v = getAttrExact(pgMarTag, 'w', 'gutter');
        return v ? parseInt(v, 10) : undefined;
      })(),
    };
  }

  // Header/footer references
  const headerRefs = getAllTagsNS(xml, 'w', 'headerReference');
  if (headerRefs.length > 0) {
    sectPr.headerRefs = headerRefs.map((ref) => ({
      type: getAttrExact(ref, 'w', 'type') || 'default',
      rId: getAttrExact(ref, 'r', 'id') || '',
    }));
  }
  const footerRefs = getAllTagsNS(xml, 'w', 'footerReference');
  if (footerRefs.length > 0) {
    sectPr.footerRefs = footerRefs.map((ref) => ({
      type: getAttrExact(ref, 'w', 'type') || 'default',
      rId: getAttrExact(ref, 'r', 'id') || '',
    }));
  }

  sectPr.titlePg = getBoolTag(xml, 'titlePg');

  return withRaw(cleanObj(sectPr), sectPrXml) as DocxSectionProperties;
}

// ─── Styles Extraction ──────────────────────────────────────

function extractStyles(stylesXml: string): DocxDesignProtocol['styles'] {
  const definitions: DocxStyleDef[] = [];

  const styleTags = getAllTagsNS(stylesXml, 'w', 'style');
  for (const styleXml of styleTags) {
    const styleId = getAttrExact(styleXml, 'w', 'styleId');
    const type = getAttrExact(styleXml, 'w', 'type');
    if (!styleId || !type) continue;

    const nameTag = getTagFull(styleXml, 'name');
    const name = nameTag ? getAttrExact(nameTag, 'w', 'val') || styleId : styleId;

    const def: DocxStyleDef = {
      styleId,
      type,
      name,
      basedOn: getValTag(styleXml, 'basedOn'),
      next: getValTag(styleXml, 'next'),
      link: getValTag(styleXml, 'link'),
      isDefault: styleXml.includes('w:default="1"'),
      pPr: extractParagraphProperties(styleXml),
      rPr: extractRunProperties(styleXml),
      rawXml: styleXml,
    };

    definitions.push(cleanObj(def) as DocxStyleDef);
  }

  // Doc defaults
  let docDefaults: DocxDesignProtocol['styles']['docDefaults'] = undefined;
  const docDefaultsXml = getTagContentNS(stylesXml, 'w', 'docDefaults');
  if (docDefaultsXml) {
    docDefaults = {};
    const rPrDefaultXml = getTagContentNS(docDefaultsXml, 'w', 'rPrDefault');
    if (rPrDefaultXml) docDefaults.rPrDefault = extractRunProperties(rPrDefaultXml);
    const pPrDefaultXml = getTagContentNS(docDefaultsXml, 'w', 'pPrDefault');
    if (pPrDefaultXml) docDefaults.pPrDefault = extractParagraphProperties(pPrDefaultXml);
  }

  return {
    docDefaults,
    definitions,
    rawXml: stylesXml,
  };
}

// ─── Numbering Extraction ───────────────────────────────────

function extractNumbering(numberingXml: string): DocxDesignProtocol['numbering'] {
  const abstractNums: DocxAbstractNum[] = [];
  const nums: DocxNum[] = [];

  const abstractNumTags = getAllTagsNS(numberingXml, 'w', 'abstractNum');
  for (const anXml of abstractNumTags) {
    const abstractNumId = parseInt(getAttrExact(anXml, 'w', 'abstractNumId') || '0', 10);
    const levels: DocxAbstractNum['levels'] = [];

    const lvlTags = getAllTagsNS(anXml, 'w', 'lvl');
    for (const lvlXml of lvlTags) {
      const ilvl = parseInt(getAttrExact(lvlXml, 'w', 'ilvl') || '0', 10);
      levels.push({
        ilvl,
        numFmt: getValTag(lvlXml, 'numFmt') || 'decimal',
        lvlText: getValTag(lvlXml, 'lvlText') || '',
        start: getNumValTag(lvlXml, 'start'),
        jc: getValTag(lvlXml, 'jc'),
        rawXml: lvlXml,
      });
    }

    abstractNums.push({ abstractNumId, levels, rawXml: anXml });
  }

  const numTags = getAllTagsNS(numberingXml, 'w', 'num');
  for (const numXml of numTags) {
    const numId = parseInt(getAttrExact(numXml, 'w', 'numId') || '0', 10);
    const abstractNumIdRef = getValTag(numXml, 'abstractNumId');
    if (abstractNumIdRef) {
      const overrides: DocxNum['overrides'] = [];
      for (const ovXml of getAllTagsNS(numXml, 'w', 'lvlOverride')) {
        const ilvl = parseInt(getAttrExact(ovXml, 'w', 'ilvl') || '0', 10);
        const startOverride = getNumValTag(ovXml, 'startOverride');
        overrides.push({
          ilvl,
          ...(startOverride !== undefined ? { startOverride } : {}),
        });
      }
      nums.push({
        numId,
        abstractNumId: parseInt(abstractNumIdRef, 10),
        ...(overrides.length > 0 ? { overrides } : {}),
      });
    }
  }

  return { abstractNums, nums, rawXml: numberingXml };
}

// ─── Relationships Extraction ───────────────────────────────

function extractRelationships(relsXml: string): DocxRelationship[] {
  const rels: DocxRelationship[] = [];
  const relTags = relsXml.match(/<Relationship[^>]*\/>/gi) || [];
  for (const relTag of relTags) {
    const id = getSimpleAttr(relTag, 'Id') || '';
    const type = getSimpleAttr(relTag, 'Type') || '';
    const target = getSimpleAttr(relTag, 'Target') || '';
    const targetMode = getSimpleAttr(relTag, 'TargetMode');
    rels.push({ id, type: type.split('/').pop() || type, typeUri: type, target, targetMode });
  }
  return rels;
}

// ─── Header/Footer Extraction ───────────────────────────────

function extractHeaderFooter(
  xml: string,
  type: 'header' | 'footer',
  rId: string,
  headerType: string
): DocxHeaderFooter {
  return {
    type,
    rId,
    headerType,
    content: extractBlockContent(xml),
    rawXml: xml,
  };
}

// ─── Utility ────────────────────────────────────────────────

/**
 * Drop undefined / null members, recursively; a nested object left empty is
 * dropped too. Only removes optional members, so the result keeps the input type.
 */
function cleanObj<T extends object>(obj: T): T {
  const cleaned: Record<string, unknown> = {};
  const entries: Array<[string, unknown]> = Object.entries(obj);
  for (const [key, val] of entries) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'object' && !Array.isArray(val)) {
      const c = cleanObj(val);
      if (Object.keys(c).length > 0) cleaned[key] = c;
    } else {
      cleaned[key] = val;
    }
  }
  return cleaned as T;
}

// ─── Image Embedding ────────────────────────────────────────

/** Re-export OMML text scrape for markdown / tests. */
export { scrapeOmmlText };

export interface DistillDocxOptions {
  /**
   * Inline every picture as base64 `imageData` — a self-contained design for
   * lossless round-trips that outlive the tmp floor. Default: false, pictures
   * are written as files and referenced by `imagePath` (the writer accepts
   * either), keeping the design small for image-heavy documents.
   */
  embedImages?: boolean;
  /** Text readers can select diagram text and optionally document images for OCR/export. */
  packagePayloads?: 'all' | 'images' | 'text';
  /** Where extracted pictures go (repo-relative or absolute inside the repo). Default: a per-document dir under sharedTmp. */
  imageDir?: string;
}

/**
 * Walk body blocks and attach the picture of every drawing that references an
 * image rId — as a file (`imagePath`) or, with `embed`, inline base64. Returns the
 * package paths of the pictures attached (the writer re-emits those itself).
 */
async function embedImageData(
  body: DocxBlockContent[],
  relationships: DocxDesignProtocol['relationships'],
  zip: JSZip,
  output: { embed: boolean; imageDir: () => string }
): Promise<Set<string>> {
  // Build rId → target map for image relationships
  const imageRels = new Map<string, string>();
  for (const rel of relationships) {
    if (rel.type === 'image' && rel.targetMode !== 'External') {
      imageRels.set(rel.id, rel.target);
    }
  }
  if (imageRels.size === 0) return new Set();

  // Drawings that reference a packaged image, in every paragraph (tables, content
  // controls, custom markup and run-level wrappers included).
  const pending: Array<{ drawing: DocxDrawing; mediaPath: string }> = [];
  for (const paragraph of docxBlockParagraphs(body)) {
    for (const run of docxParagraphRuns(paragraph.content)) {
      for (const c of run.content) {
        if (c.type !== 'drawing' || !c.drawing.imageRId) continue;
        const target = imageRels.get(c.drawing.imageRId);
        const mediaPath = target ? `word/${target}` : undefined;
        if (mediaPath && zip.file(mediaPath)) pending.push({ drawing: c.drawing, mediaPath });
      }
    }
  }

  // Resolve async reads
  const written = new Map<string, string>();
  const embedded = new Map<string, string>();
  for (const { drawing, mediaPath } of pending) {
    const entry = zip.file(mediaPath);
    if (entry && output.embed) {
      let data = embedded.get(mediaPath);
      if (data === undefined) {
        data = await entry.async('base64');
        embedded.set(mediaPath, data);
      }
      drawing.imageData = data;
    } else if (entry) {
      let filePath = written.get(mediaPath);
      if (!filePath) {
        const dir = output.imageDir();
        safeMkdir(dir, { recursive: true });
        // Part names are unique within a package (word/media/imageN.ext).
        filePath = path.join(dir, path.posix.basename(mediaPath));
        safeWriteFile(filePath, await entry.async('nodebuffer'));
        written.set(mediaPath, filePath);
      }
      drawing.imagePath = filePath;
    }
  }
  return new Set(pending.map((p) => p.mediaPath));
}

// ─── Source Parts ───────────────────────────────────────────

/** Parts the writer always produces itself from the design — never carried. */
const WRITER_PART_PATHS = new Set([
  '[Content_Types].xml',
  '_rels/.rels',
  'word/document.xml',
  'word/_rels/document.xml.rels',
  'word/styles.xml',
  'word/theme/theme1.xml',
]);

/**
 * Macro parts. A `.docx` main document cannot carry a VBA project (Word refuses
 * the package), so macros are intentionally not carried.
 */
const MACRO_PART = /^word\/(?:_rels\/)?vba[^/]*$/i;

/** Resolve a document.xml.rels target to its package-relative part path. */
function resolveRelTarget(sourcePartPath: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(sourcePartPath), target));
}

/** Content type of a part from the source `[Content_Types].xml`: its Override, else its extension's Default. */
function sourceContentTypes(
  contentTypesXml: string | null
): (partPath: string) => string | undefined {
  const overrides = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const tag of contentTypesXml?.match(/<(?:Override|Default)\b[^>]*>/g) ?? []) {
    const rawContentType = getSimpleAttr(tag, 'ContentType');
    if (!rawContentType) continue;
    const contentType = decodeEntities(rawContentType);
    const partName = getSimpleAttr(tag, 'PartName');
    const extension = getSimpleAttr(tag, 'Extension');
    if (tag.startsWith('<Override') && partName)
      overrides.set(decodeEntities(partName).replace(/^\//, ''), contentType);
    else if (extension) defaults.set(extension.toLowerCase(), contentType);
  }
  return (partPath) =>
    overrides.get(partPath) ??
    defaults.get(path.posix.extname(partPath).replace(/^\./, '').toLowerCase());
}

/**
 * Every source part the writer does not produce itself, verbatim, with its source
 * content type: settings, web settings, footnotes / endnotes / comments (and the
 * commentsExtended / Ids / Extensible companions), people, the font table and
 * embedded fonts, custom XML items and their properties, the glossary document,
 * SmartArt and chart parts, VML / textbox / OLE targets, core / app / custom
 * document properties, the thumbnail, and every part's own rels. References kept
 * verbatim in the body (comment / note ids, `r:id`s) therefore resolve to the same
 * parts; the writer keeps the source rIds of carried targets and numbers its own
 * relationships around them.
 */
async function collectSourceParts(
  zip: JSZip,
  owned: ReadonlySet<string>,
  selected?: ReadonlySet<string>
): Promise<DocxPassthroughPart[]> {
  const contentTypeOf = sourceContentTypes(
    (await zip.file('[Content_Types].xml')?.async('string')) ?? null
  );
  const parts: DocxPassthroughPart[] = [];
  for (const partPath of Object.keys(zip.files).sort()) {
    const entry = zip.file(partPath);
    if (!entry || entry.dir) continue;
    if (selected && !selected.has(partPath)) continue;
    if (WRITER_PART_PATHS.has(partPath) || owned.has(partPath) || MACRO_PART.test(partPath)) {
      continue;
    }
    const bytes = await entry.async('nodebuffer');
    const text = /\.(?:xml|rels)$/i.test(partPath) ? bytes.toString('utf8') : undefined;
    const isText = text !== undefined && Buffer.from(text, 'utf8').equals(bytes);
    const contentType = partPath.endsWith('.rels') ? undefined : contentTypeOf(partPath);
    parts.push({
      path: partPath,
      content: isText ? text : bytes.toString('base64'),
      encoding: isText ? 'utf8' : 'base64',
      ...(contentType ? { contentType } : {}),
    });
  }
  return parts;
}

// ─── Main Extraction ────────────────────────────────────────

/** Accepts a file path or the raw .docx bytes. */
export async function distillDocxDesign(
  source: string | Buffer,
  options: DistillDocxOptions = {}
): Promise<DocxDesignProtocol> {
  const buffer =
    typeof source === 'string' ? (safeReadFile(source, { encoding: null }) as Buffer) : source;
  const zip = await JSZip.loadAsync(buffer);

  async function readEntry(path: string): Promise<string | null> {
    const entry = zip.file(path);
    if (!entry) return null;
    return await entry.async('string');
  }

  // 1. Theme
  const themeXml = await readEntry('word/theme/theme1.xml');
  const theme: DocxTheme = themeXml ? extractTheme(themeXml) : { colors: {} };

  // 2. Styles
  const stylesXml = await readEntry('word/styles.xml');
  const styles = stylesXml ? extractStyles(stylesXml) : { definitions: [] };

  // 3. Numbering
  const numberingXml = await readEntry('word/numbering.xml');
  const numbering = numberingXml ? extractNumbering(numberingXml) : undefined;

  // 4. Relationships
  const docRelsXml = await readEntry('word/_rels/document.xml.rels');
  const relationships = docRelsXml ? extractRelationships(docRelsXml) : [];

  // 5. Main document
  const documentXml = await readEntry('word/document.xml');
  if (!documentXml) throw new Error('Missing word/document.xml');

  const bodyXml = getTagContentNS(documentXml, 'w', 'body') || '';
  const body = extractBlockContent(bodyXml);
  // Root tag with the source's namespace declarations, so verbatim property XML
  // (w14 / w15 / … extensions) stays well-formed after a round-trip.
  const documentElement = documentXml.match(/<w:document\b[^>]*>/)?.[0];

  // 6. Section properties
  // Intermediate sections are now captured in paragraph pPr (via extractParagraphProperties).
  // Here we only extract the body-level sectPr (the final/last section).
  // Body-level sectPr is a direct child of <w:body>, NOT inside <w:pPr>.
  // Depth-aware, so a sectPrChange (which nests the previous <w:sectPr>) never cuts
  // the element short; a body without a direct sectPr falls back to the last one.
  const sections: DocxSectionProperties[] = [];
  const bodySectPr =
    getChildElements(bodyXml, ['w:sectPr']).at(-1)?.xml ??
    getAllTagsNS(bodyXml, 'w', 'sectPr').at(-1);
  if (bodySectPr) sections.push(extractSectionProperties(bodySectPr));

  // 7. Headers and Footers
  const headersFooters: DocxHeaderFooter[] = [];
  for (const rel of relationships) {
    if (rel.type === 'header' || rel.type === 'footer') {
      const partPath = `word/${rel.target}`;
      const partXml = await readEntry(partPath);
      if (partXml) {
        // Determine header type from section refs
        let headerType = 'default';
        for (const sect of sections) {
          const refs = rel.type === 'header' ? sect.headerRefs : sect.footerRefs;
          const ref = refs?.find((r) => r.rId === rel.id);
          if (ref) {
            headerType = ref.type;
            break;
          }
        }
        headersFooters.push(extractHeaderFooter(partXml, rel.type, rel.id, headerType));
      }
    }
  }

  // 8. Attach pictures: files by default, inline base64 when embedImages is set.
  // The default dir is per document (content hash) so documents — and
  // tenants — never share or overwrite each other's extracted images.
  const embeddedPictures =
    options.packagePayloads === 'text'
      ? new Set<string>()
      : await embedImageData(body, relationships, zip, {
          embed: options.embedImages === true,
          imageDir: () =>
            options.imageDir
              ? pathResolver.rootResolve(options.imageDir)
              : pathResolver.sharedTmp(`native-docx/images/${sha256Hex(buffer).slice(0, 16)}`),
        });
  resealTextboxes(body);

  // 9. Every other source part, verbatim (see collectSourceParts). Parts the
  // writer produces from the design — numbering, headers / footers, pictures it
  // re-embeds — are not carried.
  const ownedParts = new Set<string>(embeddedPictures);
  if (numbering) ownedParts.add('word/numbering.xml');
  for (const hf of headersFooters) {
    const target = relationships.find((r) => r.id === hf.rId)?.target;
    if (target) ownedParts.add(resolveRelTarget('word/document.xml', target));
  }
  const selectedParts =
    options.packagePayloads && options.packagePayloads !== 'all'
      ? new Set(
          Object.keys(zip.files).filter((name) => /^word\/diagrams\/data[^/]*\.xml$/i.test(name))
        )
      : undefined;
  if (options.packagePayloads === 'images') {
    for (const rel of relationships) {
      if (rel.type === 'image' && rel.targetMode !== 'External') {
        selectedParts?.add(resolveRelTarget('word/document.xml', rel.target));
      }
    }
  }
  const passthroughParts = await collectSourceParts(zip, ownedParts, selectedParts);

  // 10. Package relationships, so core / app / custom properties and the
  // thumbnail stay attached.
  const packageRelsXml = await readEntry('_rels/.rels');
  const packageRelationships = packageRelsXml ? extractRelationships(packageRelsXml) : [];

  return {
    version: '1.0.0',
    generatedAt: nowIso(),
    theme,
    styles,
    numbering,
    body,
    sections,
    headersFooters,
    relationships,
    ...(packageRelationships.length > 0 ? { packageRelationships } : {}),
    ...(documentElement ? { documentElement } : {}),
    ...(passthroughParts.length > 0 ? { passthroughParts } : {}),
  };
}
