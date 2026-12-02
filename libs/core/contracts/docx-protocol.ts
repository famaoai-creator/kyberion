/**
 * Document Design Protocol (ADF)
 * A structured representation of DOCX visual design, following the PPTX/XLSX protocol pattern.
 * Based on ECMA-376 Part 1 WordprocessingML (Chapter 17) and Open-XML-SDK schemas.
 *
 * Lossless round-trip: property blocks (pPr, rPr, tblPr, trPr, tcPr, sectPr) carry the
 * source XML in `rawXml` and a fingerprint of their structured fields in `rawSig`.
 * Renderers emit `rawXml` verbatim while `rawSig` still matches the structured
 * fields, so untouched blocks keep every attribute the model does not represent
 * (character-unit indents, kinsoku, tabs, w14 extensions, …). Editing a structured
 * field changes the fingerprint and the block is rendered from the fields instead.
 * A block with `rawXml` but no `rawSig` keeps the legacy "raw wins" behaviour.
 */

/** Keys that never take part in a property block's fingerprint. */
const DOCX_RAW_KEYS = new Set(['rawXml', 'rawSig']);

function canonicalDocxProps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalDocxProps);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (DOCX_RAW_KEYS.has(key)) continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined || v === null) continue;
      const c = canonicalDocxProps(v);
      if (c && typeof c === 'object' && !Array.isArray(c) && Object.keys(c).length === 0) continue;
      out[key] = c;
    }
    return out;
  }
  return value;
}

/**
 * Fingerprint of a property block's structured fields (FNV-1a over canonical JSON,
 * ignoring rawXml/rawSig at every depth and empty/undefined members).
 */
export function docxPropsSignature(props: object | undefined): string {
  const json = JSON.stringify(canonicalDocxProps(props ?? {}));
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    h ^= json.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** True when a block's rawXml may be emitted verbatim (see the round-trip contract above). */
export function docxRawIsCurrent(props: { rawXml?: string; rawSig?: string } | undefined): boolean {
  if (!props?.rawXml) return false;
  if (props.rawSig === undefined) return true;
  return props.rawSig === docxPropsSignature(props);
}

// ─── Open enumerations ──────────────────────────────────────

/**
 * A schema enumeration read from source XML: the known values autocomplete, and a
 * value the model does not list (a newer schema, a vendor extension) is kept as
 * written instead of being replaced by a default, so it survives an edited round trip.
 */
export type DocxOpenEnum<T extends string> = T | (string & {});

export type DocxTableWidthType = DocxOpenEnum<'auto' | 'dxa' | 'pct' | 'nil'>;
export type DocxHeaderFooterKind = DocxOpenEnum<'default' | 'first' | 'even'>;

// ─── Color ──────────────────────────────────────────────────

export interface DocxColor {
  val?: string; // Hex RGB (e.g. "FF0000")
  theme?: string; // Theme color name
  themeShade?: string; // Shade modifier
  themeTint?: string; // Tint modifier
}

// ─── Border ─────────────────────────────────────────────────

export interface DocxBorderEdge {
  val?:
    | 'none'
    | 'single'
    | 'thick'
    | 'double'
    | 'dotted'
    | 'dashed'
    | 'dashSmallGap'
    | 'dotDash'
    | 'dotDotDash'
    | 'triple'
    | 'thinThickSmallGap'
    | 'thickThinSmallGap'
    | 'thinThickThinSmallGap'
    | 'thinThickMediumGap'
    | 'thickThinMediumGap'
    | 'thinThickThinMediumGap'
    | 'thinThickLargeGap'
    | 'thickThinLargeGap'
    | 'thinThickThinLargeGap'
    | 'wave'
    | 'doubleWave'
    | 'dashDotStroked'
    | 'threeDEmboss'
    | 'threeDEngrave'
    | 'outset'
    | 'inset'
    | (string & {});
  sz?: number; // Border width in eighths of a point
  space?: number; // Spacing in points
  color?: string; // Hex RGB
}

// ─── Shading ────────────────────────────────────────────────

export interface DocxShading {
  val?: string; // Pattern (e.g. "clear", "solid")
  color?: string; // Pattern color
  fill?: string; // Background fill color (hex RGB)
}

// ─── Run Properties ─────────────────────────────────────────

export interface DocxRunProperties {
  rStyle?: string; // Character style ID
  rFonts?: {
    ascii?: string;
    hAnsi?: string;
    eastAsia?: string;
    cs?: string;
    hint?: DocxOpenEnum<'default' | 'eastAsia' | 'cs'>;
    asciiTheme?: string;
    hAnsiTheme?: string;
    eastAsiaTheme?: string;
    cstheme?: string;
  };
  bold?: boolean;
  italic?: boolean;
  underline?: string; // 'single' | 'double' | 'thick' | 'dotted' | 'dash' | 'wave' | 'none'
  strike?: boolean;
  dstrike?: boolean;
  color?: DocxColor;
  sz?: number; // Font size in half-points (24 = 12pt)
  szCs?: number; // Complex script font size
  highlight?: string; // Highlight color name
  shd?: DocxShading;
  vertAlign?: DocxOpenEnum<'superscript' | 'subscript' | 'baseline'>;
  spacing?: number; // Letter spacing in twips
  outline?: boolean;
  shadow?: boolean;
  emboss?: boolean;
  imprint?: boolean;
  vanish?: boolean; // Hidden text
  lang?: { val?: string; eastAsia?: string; bidi?: string }; // Proofing / line-breaking language
  rawXml?: string; // Children of <w:rPr> (without the wrapper)
  rawSig?: string;
}

// ─── Paragraph Properties ───────────────────────────────────

export interface DocxParagraphProperties {
  pStyle?: string; // Paragraph style ID
  jc?: DocxOpenEnum<'left' | 'center' | 'right' | 'both' | 'distribute'>;
  ind?: {
    left?: number; // Twips
    right?: number;
    firstLine?: number;
    hanging?: number;
    // Character-unit indents (hundredths of a character). Word gives these
    // precedence over the twip values, so East Asian documents depend on them.
    leftChars?: number;
    rightChars?: number;
    firstLineChars?: number;
    hangingChars?: number;
  };
  spacing?: {
    before?: number; // Twips
    after?: number;
    line?: number; // Line spacing (240 = single)
    lineRule?: DocxOpenEnum<'auto' | 'exact' | 'atLeast'>;
    beforeLines?: number; // Hundredths of a line; Word prefers these over twips
    afterLines?: number;
    beforeAutospacing?: boolean;
    afterAutospacing?: boolean;
  };
  numPr?: {
    ilvl: number; // Indentation level
    numId: number; // Numbering definition ID
  };
  pBdr?: {
    top?: DocxBorderEdge;
    bottom?: DocxBorderEdge;
    left?: DocxBorderEdge;
    right?: DocxBorderEdge;
    between?: DocxBorderEdge;
  };
  shd?: DocxShading;
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreakBefore?: boolean;
  widowControl?: boolean;
  outlineLevel?: number;
  rPr?: DocxRunProperties; // Default run properties for paragraph
  sectPr?: DocxSectionProperties; // Section break (multi-section documents)
  rawXml?: string; // Children of <w:pPr> (without the wrapper)
  rawSig?: string;
}

// ─── Text Run ───────────────────────────────────────────────

export interface DocxRun {
  rPr?: DocxRunProperties;
  content: DocxRunContent[];
}

export type DocxRunContent =
  | { type: 'text'; text: string }
  | { type: 'break'; breakType?: DocxOpenEnum<'page' | 'column' | 'textWrapping'> }
  | { type: 'tab' }
  /** Carriage return inside a run (`w:cr`) — WordCraft maps this to a line break. */
  | { type: 'cr' }
  /** Soft hyphen (`w:softHyphen` / U+00AD). */
  | { type: 'softHyphen' }
  /** Non-breaking hyphen (`w:noBreakHyphen` / U+2011). */
  | { type: 'noBreakHyphen' }
  | { type: 'drawing'; drawing: DocxDrawing }
  | { type: 'fieldChar'; fldCharType: DocxOpenEnum<'begin' | 'separate' | 'end'> }
  | { type: 'instrText'; text: string }
  /** Text of a tracked deletion (`w:delText`); only valid inside a `del` revision. */
  | { type: 'delText'; text: string }
  | { type: 'sym'; font: string; char: string }
  /**
   * A shape with text frames (VML `w:pict` / `v:textbox`, DrawingML `wps:txbx`,
   * usually inside `mc:AlternateContent`). The shape XML around each
   * `w:txbxContent` is kept verbatim: `shapeXml[i]` precedes the content of
   * `textboxes[i]` (it ends with the `<w:txbxContent>` start tag) and the last
   * entry follows the final one, so `shapeXml.length === textboxes.length + 1`.
   */
  | { type: 'textbox'; shapeXml: string[]; textboxes: DocxTextbox[] }
  | { type: 'rawXml'; xml: string };

/**
 * The editable content of one `w:txbxContent`. An untouched text frame is written
 * back verbatim (`rawXml` / `rawSig`, as for property blocks).
 */
export interface DocxTextbox {
  content: DocxBlockContent[];
  /** Inside `mc:Fallback`: the legacy copy of a text frame, not live text. */
  fallback?: boolean;
  /**
   * Index (in the same `textboxes`) of the frame this fallback copies. When that
   * frame is edited, this one is rewritten from its content so the
   * `mc:Choice` and `mc:Fallback` renderings stay identical.
   */
  mirrorOf?: number;
  rawXml?: string;
  rawSig?: string;
}

// ─── Drawing (inline/anchored images and shapes) ────────────

export interface DocxDrawing {
  type: 'inline' | 'anchor';
  name?: string;
  description?: string;
  extent?: { cx: number; cy: number }; // EMUs
  // Anchor-specific
  positionH?: { relativeFrom: string; offset?: number };
  positionV?: { relativeFrom: string; offset?: number };
  behindDoc?: boolean;
  wrapType?: 'none' | 'square' | 'tight' | 'through' | 'topAndBottom';
  // Image reference
  imageRId?: string;
  imagePath?: string;
  imageData?: string; // Base64-encoded image binary (for lossless round-trip)
  // Shape properties
  spPrXml?: string;
  rawXml?: string;
}

// ─── Hyperlink ──────────────────────────────────────────────

interface DocxHyperlinkTarget {
  rId?: string;
  anchor?: string;
  /** Other start-tag attributes verbatim (`w:tooltip`, `w:history`, `w:tgtFrame`, …). */
  extraAttrs?: string;
}

/**
 * A hyperlink. The distiller writes `content` — any paragraph content (runs,
 * revisions, fields, content controls, bookmarks, …), all editable. Hand-built
 * designs may still give plain `runs`.
 */
export type DocxHyperlink = DocxHyperlinkTarget &
  ({ content: DocxParagraphContent[]; runs?: never } | { runs: DocxRun[]; content?: never });

/** The content of a hyperlink, whichever form it was given in. */
export function docxHyperlinkContent(hyperlink: DocxHyperlink): DocxParagraphContent[] {
  return hyperlink.content ?? (hyperlink.runs ?? []).map((run) => ({ type: 'run', run }));
}

// ─── Bookmark ───────────────────────────────────────────────

export interface DocxBookmark {
  id: number;
  name: string;
}

// ─── Tracked change (revision) ──────────────────────────────

/** Run-level tracked change wrappers (`w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`). */
export type DocxRevisionKind = 'ins' | 'del' | 'moveFrom' | 'moveTo';

/** True for revision kinds whose runs are no longer live text (deleted / moved away). */
export function isDocxRemovedRevision(type: string): type is 'del' | 'moveFrom' {
  return type === 'del' || type === 'moveFrom';
}

/** Attributes of a run-level revision. */
export interface DocxRevision {
  id?: string;
  author?: string;
  date?: string;
  /** Other source attributes (e.g. `w16du:dateUtc`), written back verbatim. */
  extraAttrs?: string;
}

/**
 * Verbatim parts of a content control (`w:sdt`): the complete source `<w:sdtPr>` /
 * `<w:sdtEndPr>` elements (alias, tag, lock, data binding, …). The children of
 * `<w:sdtContent>` stay editable model content.
 */
export interface DocxSdtParts {
  sdtPrXml?: string;
  sdtEndPrXml?: string;
}

/**
 * Verbatim parts of a markup wrapper (`w:customXml`, `w:smartTag`, `w:fldSimple`, `w:dir`, `w:bdo`):
 * the source start-tag attributes and its properties element (`w:customXmlPr`, `w:smartTagPr`, `w:fldData`).
 */
export interface DocxTagWrapperParts {
  attrs?: string;
  propsXml?: string;
}

/** Run-level markup wrappers whose wrapped runs stay editable (field results, bidi, …). */
export type DocxTagWrapperKind = 'smartTag' | 'customXml' | 'fldSimple' | 'dir' | 'bdo';

/** Wrapper elements around paragraph, row, cell or run content. */
export type DocxContainerWrapper =
  ({ type: 'sdt' } & DocxSdtParts) | ({ type: 'customXml' } & DocxTagWrapperParts);

// ─── Paragraph ──────────────────────────────────────────────

export type DocxParagraphContent =
  | { type: 'run'; run: DocxRun }
  | { type: 'hyperlink'; hyperlink: DocxHyperlink }
  | { type: 'bookmarkStart'; bookmark: DocxBookmark }
  | { type: 'bookmarkEnd'; id: number }
  /**
   * Tracked change wrapping runs. Deleted runs carry their text as `delText` run
   * content; `del` and `moveFrom` content is not live text (isDocxRemovedRevision).
   * Move range markers (`w:moveFromRangeStart`, …) are kept as `rawXml`.
   */
  | {
      [K in DocxRevisionKind]: {
        type: K;
        revision: DocxRevision;
        content: DocxParagraphContent[];
      };
    }[DocxRevisionKind]
  /** Run-level content control; the runs inside `<w:sdtContent>` are editable. */
  | ({ type: 'sdt'; content: DocxParagraphContent[] } & DocxSdtParts)
  /** Run-level custom markup; the wrapped runs are editable. */
  | {
      [K in DocxTagWrapperKind]: {
        type: K;
        content: DocxParagraphContent[];
      } & DocxTagWrapperParts;
    }[DocxTagWrapperKind]
  | { type: 'rawXml'; xml: string };

/**
 * Every run of a paragraph's content, in document order, descending into
 * hyperlinks, tracked changes, content controls and custom markup.
 */
export function docxParagraphRuns(content: DocxParagraphContent[]): DocxRun[] {
  const runs: DocxRun[] = [];
  for (const pc of content) {
    if (pc.type === 'run') runs.push(pc.run);
    else if (pc.type === 'hyperlink')
      runs.push(...docxParagraphRuns(docxHyperlinkContent(pc.hyperlink)));
    else if ('content' in pc) runs.push(...docxParagraphRuns(pc.content));
  }
  return runs;
}

export interface DocxParagraph {
  pPr?: DocxParagraphProperties;
  content: DocxParagraphContent[];
  rawXml?: string;
}

// ─── Table ──────────────────────────────────────────────────

export interface DocxTableProperties {
  tblStyle?: string;
  tblW?: { w: number; type: DocxTableWidthType };
  tblInd?: { w: number; type: string };
  tblBorders?: {
    top?: DocxBorderEdge;
    left?: DocxBorderEdge;
    bottom?: DocxBorderEdge;
    right?: DocxBorderEdge;
    insideH?: DocxBorderEdge;
    insideV?: DocxBorderEdge;
  };
  tblCellMar?: {
    top?: number;
    left?: number;
    bottom?: number;
    right?: number;
  };
  jc?: string;
  rawXml?: string; // Full <w:tblPr> element
  rawSig?: string;
}

export interface DocxTableCellProperties {
  tcW?: { w: number; type: DocxTableWidthType };
  vMerge?: 'restart' | 'continue' | undefined;
  hMerge?: 'restart' | 'continue' | undefined;
  gridSpan?: number;
  shd?: DocxShading;
  vAlign?: DocxOpenEnum<'top' | 'center' | 'bottom'>;
  tcBorders?: {
    top?: DocxBorderEdge;
    left?: DocxBorderEdge;
    bottom?: DocxBorderEdge;
    right?: DocxBorderEdge;
  };
  rawXml?: string; // Full <w:tcPr> element
  rawSig?: string;
}

export interface DocxTableCell {
  /** Optional discriminant against DocxTableCellWrapper; plain cells may omit it. */
  type?: 'cell';
  tcPr?: DocxTableCellProperties;
  content: DocxBlockContent[]; // Cells contain paragraphs/tables
}

/** A content control or custom markup wrapping one or more cells of a row. */
export type DocxTableCellWrapper = DocxContainerWrapper & { cells: DocxTableCellItem[] };
/** A positioned marker between cells (bookmark, permission, move range, …), kept verbatim. */
export interface DocxRawXmlItem {
  type: 'rawXml';
  xml: string;
}
export type DocxTableCellItem = DocxTableCell | DocxTableCellWrapper | DocxRawXmlItem;

export interface DocxTableRow {
  /** Optional discriminant against DocxTableRowWrapper; plain rows may omit it. */
  type?: 'row';
  /** Source `<w:tblPrEx>` (table property exceptions for this row), written back verbatim. */
  tblPrExXml?: string;
  trPr?: {
    trHeight?: { val: number; hRule?: DocxOpenEnum<'atLeast' | 'exact' | 'auto'> };
    cantSplit?: boolean;
    tblHeader?: boolean; // Header row repeated on each page
    rawXml?: string; // Full <w:trPr> element
    rawSig?: string;
  };
  cells: DocxTableCellItem[];
}

/** A content control (e.g. a repeating section) or custom markup wrapping rows. */
export type DocxTableRowWrapper = DocxContainerWrapper & { rows: DocxTableRowItem[] };
export type DocxTableRowItem = DocxTableRow | DocxTableRowWrapper | DocxRawXmlItem;

export interface DocxTable {
  tblPr?: DocxTableProperties;
  tblGrid: number[]; // Column widths in twips
  rows: DocxTableRowItem[];
  rawXml?: string;
}

/**
 * The rows of a table in document order, unwrapping content controls / custom
 * markup and skipping positioned markers between rows.
 */
export function docxTableRows(rows: DocxTableRowItem[]): DocxTableRow[] {
  return rows.flatMap((item) => {
    if (item.type === 'rawXml') return [];
    return item.type === 'sdt' || item.type === 'customXml' ? docxTableRows(item.rows) : [item];
  });
}

/**
 * The cells of a row in document order, unwrapping content controls / custom
 * markup and skipping positioned markers between cells.
 */
export function docxRowCells(cells: DocxTableCellItem[]): DocxTableCell[] {
  return cells.flatMap((item) => {
    if (item.type === 'rawXml') return [];
    return item.type === 'sdt' || item.type === 'customXml' ? docxRowCells(item.cells) : [item];
  });
}

// ─── Body Content (block-level) ─────────────────────────────

export type DocxBlockContent =
  | { type: 'paragraph'; paragraph: DocxParagraph }
  | { type: 'table'; table: DocxTable }
  /**
   * Block-level content control: `sdtPrXml` / `sdtEndPrXml` verbatim, `content` is
   * the editable `<w:sdtContent>`. A `rawXml` wins over all three.
   */
  | ({ type: 'sdt'; content: DocxBlockContent[]; rawXml?: string } & DocxSdtParts)
  /** Block-level custom markup (`w:customXml`) around editable paragraphs / tables. */
  | ({ type: 'customXml'; content: DocxBlockContent[] } & DocxTagWrapperParts)
  /**
   * Tracked change wrapping whole paragraphs / tables (emitted by some generators).
   * `del` / `moveFrom` content is not live text (isDocxRemovedRevision).
   */
  | {
      [K in DocxRevisionKind]: { type: K; revision: DocxRevision; content: DocxBlockContent[] };
    }[DocxRevisionKind]
  /** Positioned markers (bookmarks, permissions, comment / move ranges, …) kept verbatim. */
  | { type: 'rawXml'; xml: string };

/**
 * Every paragraph of a block list in document order, descending into tables
 * (including wrapped rows / cells), content controls, custom markup and the
 * text frames of shapes in its runs (fallback copies included).
 */
export function docxBlockParagraphs(blocks: DocxBlockContent[]): DocxParagraph[] {
  const out: DocxParagraph[] = [];
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      out.push(block.paragraph);
      for (const run of docxParagraphRuns(block.paragraph.content)) {
        for (const c of run.content) {
          if (c.type !== 'textbox') continue;
          for (const textbox of c.textboxes) out.push(...docxBlockParagraphs(textbox.content));
        }
      }
    } else if (block.type === 'table') {
      for (const row of docxTableRows(block.table.rows)) {
        for (const cell of docxRowCells(row.cells)) out.push(...docxBlockParagraphs(cell.content));
      }
    } else if (block.type !== 'rawXml') {
      // content controls, custom markup and block-level revisions
      out.push(...docxBlockParagraphs(block.content));
    }
  }
  return out;
}

// ─── Section Properties ─────────────────────────────────────

export interface DocxSectionProperties {
  pgSz?: {
    w: number; // Page width in twips
    h: number; // Page height in twips
    orient?: DocxOpenEnum<'portrait' | 'landscape'>;
  };
  pgMar?: {
    top: number;
    right: number;
    bottom: number;
    left: number;
    header: number;
    footer: number;
    gutter?: number;
  };
  headerRefs?: Array<{ type: DocxHeaderFooterKind; rId: string }>;
  footerRefs?: Array<{ type: DocxHeaderFooterKind; rId: string }>;
  pgNumType?: { start?: number; fmt?: string };
  cols?: { num?: number; space?: number; sep?: boolean };
  docGrid?: { linePitch?: number; type?: string };
  titlePg?: boolean; // Different first page header/footer
  rawXml?: string; // Full <w:sectPr> element
  rawSig?: string;
}

// ─── Header / Footer ───────────────────────────────────────

export interface DocxHeaderFooter {
  type: 'header' | 'footer';
  rId: string;
  headerType: DocxHeaderFooterKind;
  content: DocxBlockContent[];
  rawXml?: string;
}

// ─── Style Definition ───────────────────────────────────────

export interface DocxStyleDef {
  styleId: string;
  type: DocxOpenEnum<'paragraph' | 'character' | 'table' | 'numbering'>;
  name: string;
  basedOn?: string;
  next?: string;
  link?: string;
  isDefault?: boolean;
  uiPriority?: number;
  semiHidden?: boolean;
  unhideWhenUsed?: boolean;
  pPr?: DocxParagraphProperties;
  rPr?: DocxRunProperties;
  tblPr?: DocxTableProperties;
  rawXml?: string;
}

// ─── Numbering Definition ───────────────────────────────────

export interface DocxAbstractNum {
  abstractNumId: number;
  levels: Array<{
    ilvl: number;
    numFmt: string; // 'decimal' | 'bullet' | 'lowerLetter' | etc.
    lvlText: string; // e.g. "%1." or "●"
    start?: number;
    jc?: string;
    pPr?: DocxParagraphProperties;
    rPr?: DocxRunProperties;
    rawXml?: string;
  }>;
  rawXml?: string;
}

export interface DocxNum {
  numId: number;
  abstractNumId: number;
  overrides?: Array<{
    ilvl: number;
    startOverride?: number;
  }>;
}

// ─── Theme ──────────────────────────────────────────────────

export interface DocxTheme {
  name?: string;
  colors: { [key: string]: string }; // dk1, lt1, dk2, lt2, accent1-6, hlink, folHlink
  majorFont?: string;
  minorFont?: string;
  rawXml?: string;
}

// ─── Source / Layout / Numbering Semantics ─────────────────

export interface DocxSourceDescriptor {
  format: 'markdown' | 'html' | 'text' | 'docx';
  body?: string;
  title?: string;
  path?: string;
  basePath?: string;
}

export interface DocxLayoutProfile {
  fonts?: {
    bodyJa?: string;
    bodyEn?: string;
    headingJa?: string;
    headingEn?: string;
  };
  sizes?: {
    body?: number; // pt
    heading1?: number; // pt
    heading2?: number;
    heading3?: number;
    heading4?: number;
    heading5?: number;
    code?: number;
  };
  page?: {
    width?: number; // twips
    height?: number; // twips
    marginTop?: number;
    marginRight?: number;
    marginBottom?: number;
    marginLeft?: number;
    marginHeader?: number;
    marginFooter?: number;
    marginGutter?: number;
  };
  indent?: {
    bodyLeft?: number; // twips
    bodyFirstLine?: number; // twips
    bodyRight?: number; // twips
    bodyLeftChars?: number; // Word char unit x100
    heading4Left?: number; // twips
    heading4Hanging?: number; // twips
  };
  bullet?: {
    level0?: string;
    level1?: string;
    level2?: string;
  };
}

export interface DocxNumberingPolicy {
  headings?: {
    enabled?: boolean;
    preserveExisting?: boolean;
    levelFormats?: Array<'decimal' | 'decimal-dot' | 'paren-decimal' | 'circled-decimal'>;
  };
  figures?: {
    enabled?: boolean;
    format?: 'sequential' | 'chapter';
    prefix?: string;
    chapterLevel?: number;
    resetOnHeadingLevel?: number;
  };
  tables?: {
    enabled?: boolean;
    format?: 'sequential' | 'chapter';
    prefix?: string;
    chapterLevel?: number;
    resetOnHeadingLevel?: number;
  };
}

// ─── Passthrough Parts ──────────────────────────────────────

/**
 * A package part carried through extract → render. UTF-8 XML can be stored
 * as text; binary data and XML with other encodings use base64 to preserve
 * their original bytes. Source parts include comments, settings, custom XML,
 * thumbnails, and document properties.
 */
export interface DocxPassthroughPart {
  /** Package-relative path, e.g. "word/footnotes.xml" or "customXml/item1.xml". */
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
  /** Content type from the source package, for parts the engine has no mapping for. */
  contentType?: string;
}

/** A package relationship. `type` is the last segment of the type URI. */
export interface DocxRelationship {
  id: string;
  type: string;
  /**
   * The full relationship type URI from the source, for types outside the
   * officeDocument namespace (commentsExtended, commentsIds, people, …).
   */
  typeUri?: string;
  target: string;
  targetMode?: string;
}

// ─── Root Protocol ──────────────────────────────────────────

export interface DocxDesignProtocol {
  version: string;
  generatedAt: string;
  source?: DocxSourceDescriptor;
  passthroughParts?: DocxPassthroughPart[];
  theme: DocxTheme;
  layoutProfile?: DocxLayoutProfile;
  numberingPolicy?: DocxNumberingPolicy;
  styles: {
    docDefaults?: {
      rPrDefault?: DocxRunProperties;
      pPrDefault?: DocxParagraphProperties;
    };
    definitions: DocxStyleDef[];
    rawXml?: string;
  };
  numbering?: {
    abstractNums: DocxAbstractNum[];
    nums: DocxNum[];
    rawXml?: string;
  };
  body: DocxBlockContent[];
  sections: DocxSectionProperties[];
  headersFooters: DocxHeaderFooter[];
  relationships: DocxRelationship[];
  /**
   * Source package relationships (`_rels/.rels`). The writer keeps those that point at parts it writes (document, core /
   * app / custom properties, thumbnail, carried parts) with their source ids.
   */
  packageRelationships?: DocxRelationship[];
  /**
   * Opening tag of the source <w:document> element. Keeps the source's namespace
   * declarations and mc:Ignorable list so verbatim rawXml (w14, w15, …) stays valid.
   */
  documentElement?: string;
  extensions?: string;
}
