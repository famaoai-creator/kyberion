/**
 * WordprocessingML XML text helpers.
 *
 * Escape behaviour aligned with WordCraft `crates/docx/src/xml.rs` `esc`
 * (MIT OR Apache-2.0): named entities, whitespace as character refs, drop
 * characters XML 1.0 cannot carry.
 */
import { decodeEntities } from '../foundation/text-escaping.js';

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

/** Escape for element text or attribute values (WordCraft `xml::esc`). */
export function escapeDocxXml(s: string): string {
  let out = '';
  for (const c of s) {
    const code = c.codePointAt(0) ?? 0;
    if (c === '&') out += '&amp;';
    else if (c === '<') out += '&lt;';
    else if (c === '>') out += '&gt;';
    else if (c === '"') out += '&quot;';
    else if (c === "'") out += '&apos;';
    else if (c === '\t') out += '&#9;';
    else if (c === '\n') out += '&#10;';
    else if (c === '\r') out += '&#13;';
    else if (isXmlChar(code)) out += c;
  }
  return out;
}

/**
 * Decode entities then drop control chars WordCraft `clean_text` would strip
 * (keep tab; map CR/LF to space for `w:t` body text).
 */
export function cleanDocxText(raw: string): string {
  let out = '';
  for (const c of decodeEntities(raw)) {
    const code = c.codePointAt(0) ?? 0;
    if (c === '\n' || c === '\r') out += ' ';
    else if (c === '\t') out += '\t';
    else if (code < 0x20) continue;
    else out += c;
  }
  return out;
}

/** Normalize `w:sym/@w:char` to uppercase hex digits (WordCraft runs.rs). */
export function normalizeSymChar(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^0x/i, '').replace(/^U\+/i, '').replace(/^#x/i, '');
  s = s.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return s;
}

/**
 * Split a plain text string into WordML run children: tabs, breaks, soft /
 * no-break hyphens become empty elements (WordCraft `para_content` pieces).
 */
export function splitDocxTextToXml(text: string): string {
  let out = '';
  let buf = '';
  const flush = () => {
    if (!buf) return;
    out += `<w:t xml:space="preserve">${escapeDocxXml(buf)}</w:t>`;
    buf = '';
  };
  for (const ch of text) {
    if (ch === '\t') {
      flush();
      out += '<w:tab/>';
    } else if (ch === '\n') {
      flush();
      out += '<w:br/>';
    } else if (ch === '\u000c') {
      flush();
      out += '<w:br w:type="page"/>';
    } else if (ch === '\u000e') {
      flush();
      out += '<w:br w:type="column"/>';
    } else if (ch === '\u00ad') {
      flush();
      out += '<w:softHyphen/>';
    } else if (ch === '\u2011') {
      flush();
      out += '<w:noBreakHyphen/>';
    } else {
      buf += ch;
    }
  }
  flush();
  return out;
}

/** Common image Default content types keyed by file extension. */
export const DOCX_IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  emf: 'image/x-emf',
  wmf: 'image/x-wmf',
};

/** Content types for `word/diagrams/*` (SmartArt / DrawingML diagrams). */
export function diagramPartContentType(partPath: string): string | undefined {
  const base = partPath.split('/').pop() || '';
  if (/^data\d*\.xml$/i.test(base)) {
    return 'application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml';
  }
  if (/^layout\d*\.xml$/i.test(base)) {
    return 'application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml';
  }
  if (/^quickStyle\d*\.xml$/i.test(base)) {
    return 'application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml';
  }
  if (/^colors\d*\.xml$/i.test(base)) {
    return 'application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml';
  }
  if (/^drawing\d*\.xml$/i.test(base)) {
    return 'application/vnd.ms-office.drawingml.diagramDrawing+xml';
  }
  if (/^layoutHeader\d*\.xml$/i.test(base)) {
    return 'application/vnd.openxmlformats-officedocument.drawingml.diagramLayoutHeader+xml';
  }
  return undefined;
}

/** Flatten OMML (`m:t`) into readable text for `kyberion read`. */
export function scrapeOmmlText(xml: string): string {
  const parts: string[] = [];
  const re = /<m:t\b[^>]*>([\s\S]*?)<\/m:t>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const t = cleanDocxText(m[1]);
    if (t) parts.push(t);
  }
  return parts.join('');
}

/** Flatten SmartArt / diagram data part text (`dgm:t`, `a:t`). */
export function scrapeDiagramText(xml: string): string[] {
  const lines: string[] = [];
  const re = /<(?:dgm:t|a:t)\b[^>]*>([\s\S]*?)<\/(?:dgm:t|a:t)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const t = cleanDocxText(m[1]).trim();
    if (t && !lines.includes(t)) lines.push(t);
  }
  return lines;
}

/**
 * Markup inside verbatim XML that is not live text: AlternateContent fallbacks
 * (a duplicate of the chosen content), ruby guide text, deleted / moved-away
 * revisions and field codes.
 */
const NON_LIVE_MARKUP = [
  'mc:Fallback',
  'w:rt',
  'w:del',
  'w:moveFrom',
  'w:instrText',
  'w:delText',
  'w:delInstrText',
];

/**
 * Live text of markup kept verbatim (textboxes in VML / DrawingML, ruby base text,
 * rich hyperlinks, …): `w:t` text, one space between paragraphs.
 */
export function scrapeVerbatimText(xml: string): string {
  const live = removeDocxElements(xml, NON_LIVE_MARKUP);
  const paragraphs = live.split(/<\/w:p>/).map((chunk) => {
    const parts: string[] = [];
    for (const m of chunk.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      parts.push(cleanDocxText(m[1]));
    }
    return parts.join('');
  });
  return paragraphs
    .filter((text) => text.trim())
    .join(' ')
    .trim();
}

/** Relationship ids of pictures inside verbatim XML (`v:imagedata`, `a:blip`), fallbacks excluded. */
export function scrapeVerbatimImageRIds(xml: string): string[] {
  const live = removeDocxElements(xml, NON_LIVE_MARKUP);
  const ids: string[] = [];
  for (const m of live.matchAll(/<(?:v:imagedata|a:blip)\b[^>]*?\sr:(?:id|embed)="([^"]+)"/g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

// ─── Element structure (shared by the distiller and the native engine) ───

// Ignore XML-looking text in comments, CDATA and processing instructions.
const DOCX_ELEMENT_TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w.-]*(?::[\w.-]+)?)(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*?)?(\/?)>/g;

export interface DocxChildElement {
  /** Qualified name as written, e.g. "w:pPr", "w14:ligatures". */
  name: string;
  /** The complete element, start tag to end tag (or the self-closing tag). */
  xml: string;
}

/**
 * Direct children of an XML fragment, in document order, optionally limited to
 * `names`. Depth-aware: an element nested inside another (a table inside a cell,
 * a pPr inside pPrChange) is never returned as a direct child, and a
 * self-closing element never swallows its following siblings.
 */
export function listDocxChildElements(xml: string, names?: string[]): DocxChildElement[] {
  const wanted = names ? new Set(names.map((n) => n.toLowerCase())) : undefined;
  const out: DocxChildElement[] = [];
  let depth = 0;
  let open: { name: string; start: number } | undefined;
  for (const m of xml.matchAll(DOCX_ELEMENT_TOKEN)) {
    const [tagText, closing, name, selfClosing] = m;
    if (!name) continue;
    const at = m.index ?? 0;
    const take = !wanted || wanted.has(name.toLowerCase());
    if (closing) {
      depth--;
      if (depth === 0 && open && open.name === name) {
        out.push({ name, xml: xml.slice(open.start, at + tagText.length) });
        open = undefined;
      }
    } else if (selfClosing) {
      if (depth === 0 && take) out.push({ name, xml: tagText });
    } else {
      if (depth === 0 && take) open = { name, start: at };
      depth++;
    }
  }
  return out;
}

/** Inner XML of a single element (e.g. the content of <w:tc>…</w:tc>); '' when self-closing. */
export function docxElementInner(elementXml: string): string {
  const opening = elementXml.trimStart().matchAll(DOCX_ELEMENT_TOKEN).next().value;
  if (!opening || opening[1] || opening[3]) return '';
  const start = elementXml.length - elementXml.trimStart().length + opening[0].length;
  const end = elementXml.lastIndexOf('</');
  return start > 0 && end >= start ? elementXml.slice(start, end) : '';
}

/** ECMA-376 child sequences for the property blocks the engine re-renders. */
export const DOCX_CHILD_ORDER = {
  pPr: [
    'pStyle',
    'keepNext',
    'keepLines',
    'pageBreakBefore',
    'framePr',
    'widowControl',
    'numPr',
    'suppressLineNumbers',
    'pBdr',
    'shd',
    'tabs',
    'suppressAutoHyphens',
    'kinsoku',
    'wordWrap',
    'overflowPunct',
    'topLinePunct',
    'autoSpaceDE',
    'autoSpaceDN',
    'bidi',
    'adjustRightInd',
    'snapToGrid',
    'spacing',
    'ind',
    'contextualSpacing',
    'mirrorIndents',
    'suppressOverlap',
    'jc',
    'textDirection',
    'textAlignment',
    'textboxTightWrap',
    'outlineLvl',
    'divId',
    'cnfStyle',
    'rPr',
    'sectPr',
    'pPrChange',
  ],
  rPr: [
    // Paragraph-mark revisions (CT_ParaRPr) precede the run properties.
    'ins',
    'del',
    'moveFrom',
    'moveTo',
    'rStyle',
    'rFonts',
    'b',
    'bCs',
    'i',
    'iCs',
    'caps',
    'smallCaps',
    'strike',
    'dstrike',
    'outline',
    'shadow',
    'emboss',
    'imprint',
    'noProof',
    'snapToGrid',
    'vanish',
    'webHidden',
    'color',
    'spacing',
    'w',
    'kern',
    'position',
    'sz',
    'szCs',
    'highlight',
    'u',
    'effect',
    'bdr',
    'shd',
    'fitText',
    'vertAlign',
    'rtl',
    'cs',
    'em',
    'lang',
    'eastAsianLayout',
    'specVanish',
    'oMath',
    'rPrChange',
  ],
  tblPr: [
    'tblStyle',
    'tblpPr',
    'tblOverlap',
    'bidiVisual',
    'tblStyleRowBandSize',
    'tblStyleColBandSize',
    'tblW',
    'jc',
    'tblCellSpacing',
    'tblInd',
    'tblBorders',
    'shd',
    'tblLayout',
    'tblCellMar',
    'tblLook',
    'tblCaption',
    'tblDescription',
    'tblPrChange',
  ],
  trPr: [
    'cnfStyle',
    'divId',
    'gridBefore',
    'gridAfter',
    'wBefore',
    'wAfter',
    'cantSplit',
    'trHeight',
    'tblHeader',
    'tblCellSpacing',
    'jc',
    'hidden',
    'ins',
    'del',
    'trPrChange',
  ],
  tcPr: [
    'cnfStyle',
    'tcW',
    'gridSpan',
    'hMerge',
    'vMerge',
    'tcBorders',
    'shd',
    'noWrap',
    'tcMar',
    'textDirection',
    'tcFitText',
    'vAlign',
    'hideMark',
    'headers',
    'cellIns',
    'cellDel',
    'cellMerge',
    'tcPrChange',
  ],
  sectPr: [
    'headerReference',
    'footerReference',
    'footnotePr',
    'endnotePr',
    'type',
    'pgSz',
    'pgMar',
    'paperSrc',
    'pgBorders',
    'lnNumType',
    'pgNumType',
    'cols',
    'formProt',
    'vAlign',
    'noEndnote',
    'titlePg',
    'textDirection',
    'bidi',
    'rtlGutter',
    'docGrid',
    'printerSettings',
    'sectPrChange',
  ],
} as const;

/**
 * Merge a freshly rendered property block with the source block it replaces.
 * A source child is dropped when the distiller reads it into a structured field
 * (`owned` — the field is now authoritative, so deleting it deletes the element)
 * or when the rendered block already has an element of that name; every other
 * source child (tabs, kinsoku, tcMar, w14:…, …) is carried over. The result is
 * put back into the ECMA-376 sequence `order`; extension elements keep their
 * relative order after the known members, before any *Change element.
 */
export function mergeUnmodeledDocxChildren(
  renderedInner: string,
  rawInner: string | undefined,
  owned: ReadonlySet<string>,
  order: readonly string[]
): string {
  if (!rawInner) return renderedInner;
  const local = (name: string) => (name.startsWith('w:') ? name.slice(2) : name);
  const rank = (name: string) => {
    const i = name.startsWith('w:') ? order.indexOf(local(name)) : -1;
    if (i >= 0) return i;
    // unknown / extension members go after known ones but before change tracking
    return order.length - 1.5;
  };
  const rendered = listDocxChildElements(renderedInner);
  const renderedNames = new Set(rendered.map((c) => c.name));
  const kept = listDocxChildElements(rawInner).filter(
    (c) => !renderedNames.has(c.name) && !(c.name.startsWith('w:') && owned.has(local(c.name)))
  );
  const all = [...rendered, ...kept].map((c, seq) => ({ ...c, seq }));
  all.sort((a, b) => rank(a.name) - rank(b.name) || a.seq - b.seq);
  return all.map((c) => c.xml).join('');
}

/** Position of an element found by {@link findDocxElements}: `xml.slice(start, end)` is the element. */
export interface DocxElementRange {
  name: string;
  start: number;
  end: number;
}

/**
 * Outermost elements named `names` at any depth, in document order. Depth-aware:
 * an element of the same name nested inside a match (a fallback inside a
 * fallback, a textbox inside a textbox) belongs to that match.
 */
export function findDocxElements(xml: string, names: readonly string[]): DocxElementRange[] {
  const wanted = new Set(names);
  const out: DocxElementRange[] = [];
  let depth = 0;
  let open: { name: string; start: number; depth: number } | undefined;
  for (const m of xml.matchAll(DOCX_ELEMENT_TOKEN)) {
    const [tagText, closing, name, selfClosing] = m;
    if (!name) continue;
    const at = m.index ?? 0;
    if (closing) {
      depth--;
      if (open && depth === open.depth && name === open.name) {
        out.push({ name, start: open.start, end: at + tagText.length });
        open = undefined;
      }
    } else if (selfClosing) {
      if (!open && wanted.has(name)) out.push({ name, start: at, end: at + tagText.length });
    } else {
      if (!open && wanted.has(name)) open = { name, start: at, depth };
      depth++;
    }
  }
  return out;
}

/** `xml` without the (outermost) elements named `names`, nesting-aware. */
export function removeDocxElements(xml: string, names: readonly string[]): string {
  let out = '';
  let from = 0;
  for (const range of findDocxElements(xml, names)) {
    out += xml.slice(from, range.start);
    from = range.end;
  }
  return out + xml.slice(from);
}
