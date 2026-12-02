/**
 * PowerPoint Design Protocol (ADF)
 * A structured representation of PPTX visual design, capturing the heritage chain.
 */

export interface PptxPos {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PptxGradientStop {
  position: number; // 0-100000
  color: string;
}

export interface PptxShadow {
  type?: 'outer' | 'inner';
  blur?: number; // EMU
  dist?: number; // EMU
  dir?: number; // angle in 60000ths of a degree
  color?: string;
  opacity?: number; // 0-100
}

export interface PptxStyle {
  fill?: string;
  gradientFill?: { angle?: number; stops: PptxGradientStop[] };
  line?: string;
  lineWidth?: number;
  lineDash?: 'solid' | 'dot' | 'dash' | 'lgDash' | 'dashDot' | 'lgDashDot' | 'lgDashDotDot';
  color?: string;
  fontSize?: number;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  align?: 'left' | 'center' | 'right' | 'justify';
  valign?: 'top' | 'middle' | 'bottom';
  headArrow?: boolean;
  tailArrow?: boolean;
  rotate?: number;
  opacity?: number;
  margin?: [number, number, number, number];
  shadow?: PptxShadow;
  /**
   * roundRect corner adjust — NOT EMU. Either a fraction of the shorter side
   * (0 < r <= 1, e.g. 0.08 = 8%) or raw OOXML guide units (> 1, 50000 = 50% =
   * fully rounded). Rounded to an integer and clamped to 0..50000.
   */
  cornerRadius?: number;
  /**
   * Line spacing. Values <= 10 are a multiplier (1.3 = 130%); values > 10 are a
   * percent (130 = 130%). Both forms appear across existing protocols.
   */
  lineSpacing?: number;
  spaceBefore?: number; // points
  spaceAfter?: number; // points
  bullet?: {
    type: 'char' | 'autoNum' | 'none';
    char?: string; // e.g. '•', '→', '■'
    numFormat?: string; // e.g. 'arabicPeriod', 'romanUcPeriod'
    startAt?: number;
    color?: string;
    size?: number; // percentage relative to text (e.g. 100)
    font?: string; // font for bullet char
    indent?: number; // hanging indent in inches
    level?: number; // 0-8 indent level
  };
}

export interface PptxSmartArtData {
  dataXml?: string;
  layoutXml?: string;
  colorsXml?: string;
  quickStyleXml?: string;
  rels?: { [id: string]: { type: string; target: string } };
}

export interface PptxChartData {
  chartXml?: string;
  workbookBlob?: string; // Base64 encoded or path to extracted XLSX
  workbookTarget?: string;
  rels?: { [id: string]: { type: string; target: string } };
}

export interface PptxElement {
  type: 'shape' | 'text' | 'line' | 'image' | 'table' | 'smartart' | 'chart' | 'raw';
  name?: string;
  /** Placeholder type as read from `p:ph` (other schema values — `pic`, `obj`, `chart`, … — are kept as written). */
  placeholderType?:
    'title' | 'body' | 'ctrTitle' | 'subTitle' | 'dt' | 'ftr' | 'sldNum' | (string & {});
  pos: PptxPos;
  text?: string;
  style?: PptxStyle;
  imagePath?: string;
  imageData?: string; // Base64-encoded image binary (for lossless round-trip without external files)
  shapeType?: string;
  rows?: string[][];
  colWidths?: number[];
  tableData?: (string | number | boolean | null)[][];
  textRuns?: PptxTextRun[];
  extensions?: string;
  cNvPrXml?: string; // Raw <p:cNvPr> including extensions (creationId, etc.)
  cNvSpPrXml?: string; // Raw <p:cNvSpPr> (contains spLocks, etc.)
  cNvCxnSpPrXml?: string; // Raw <p:cNvCxnSpPr> for connectors (stCxn/endCxn)
  blipFillXml?: string; // Raw <p:blipFill> for images (preserves crop, effects)
  nvPrXml?: string; // Raw <p:nvPr> for placeholder + extensions
  spPrXml?: string;
  styleXml?: string;
  bodyPrXml?: string;
  lstStyleXml?: string;
  pXmlLst?: string[];
  smartArtData?: PptxSmartArtData;
  chartData?: PptxChartData;
  autofit?: 'normal' | 'shrink' | 'none';
  textColumns?: number;
  crop?: { top?: number; right?: number; bottom?: number; left?: number }; // percentages (0-100000)
  custGeomXml?: string; // Raw <a:custGeom> XML for freeform shapes
  altText?: string;
  linkTarget?: string;
  rawXml?: string;
  rawRels?: { [oldId: string]: string };
}

export interface PptxTextRun {
  text: string;
  options?: {
    color?: string;
    fontSize?: number;
    fontFamily?: string;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    highlight?: string;
    linkTarget?: string;
  };
}

export interface PptxSlide {
  id: string;
  background?: string;
  backgroundFill?: string;
  bgXml?: string;
  transitionXml?: string;
  notesXml?: string;
  /** Plain-text speaker notes; ignored when notesXml (round-tripped XML) is present. */
  notes?: string;
  elements: PptxElement[];
  extensions?: string;
  layoutIndex?: number; // Layout part number; defaults to the first layout, then the second when present
  rawSlideXml?: string; // Full raw slide XML for fallback reconstruction
  rawSlideRelsXml?: string; // Full raw slide rels XML
}

export interface PptxLayoutRaw {
  name: string; // e.g. "Title Slide", "Two Content"
  partNumber?: number; // Original slideLayoutN.xml suffix; older protocols use array order
  type?: string; // OOXML layout type attribute, e.g. "title", "obj", "twoObj"
  xml: string; // Full raw slideLayout XML content
  relsXml?: string; // Raw .rels XML for this layout
}

export interface PptxMasterRaw {
  xml: string; // Full raw slideMaster XML content
  relsXml?: string; // Raw .rels XML for this master
  themeXml?: string; // Associated theme XML (theme2.xml, etc.)
}

export interface PptxMasterMedia {
  fileName: string; // e.g. "image1.png"
  data: string; // Base64-encoded binary
}

export interface PptxDesignProtocol {
  version: string;
  generatedAt: string;
  canvas: { w: number; h: number };
  theme: { [key: string]: string };
  // I18N-05: BCP-47/OOXML language tag applied to generated <a:rPr>/<a:endParaRPr>
  // lang attributes (spell-check/hyphenation language, not visual style).
  // Absent = legacy default 'ja-JP' (byte-identical output to pre-I18N-05 behavior).
  locale?: string;
  // LE-01 design-defaults cascade (engine fills missing style keys consistently).
  // true = built-in defaults derived from theme fonts; object = per-key overrides.
  // Absent/false = legacy behavior (builder fallbacks), byte-identical output.
  designDefaults?:
    | boolean
    | {
        fontFamily?: string;
        textFontSize?: number;
        shapeFontSize?: number;
        textColor?: string;
        lineColor?: string;
        lineWidth?: number;
      };
  extensions?: string;
  master: {
    elements: PptxElement[]; // Master elements + layout placeholder elements (merged)
    masterOnlyCount?: number; // Number of elements that belong to the master itself (rest are from layouts)
    extensions?: string;
    bgXml?: string;
    clrMapXml?: string; // <p:clrMap> element
    txStylesXml?: string; // <p:txStyles> element
  };
  slides: PptxSlide[];

  // Raw passthrough fields for faithful master/theme/layout round-trip
  rawThemeXml?: string;
  rawMasterXml?: string;
  rawMasterRelsXml?: string;
  rawLayouts?: PptxLayoutRaw[];
  rawMasters?: PptxMasterRaw[]; // All slide masters (index 0 = slideMaster1)
  masterMedia?: PptxMasterMedia[];

  // Complete passthrough: all non-slide ZIP entries (base64 encoded)
  // Keys are entry names (e.g. "ppt/slideMasters/slideMaster2.xml"), values are base64 data.
  // When present, the engine injects these directly instead of generating from semantic fields.
  rawParts?: { [entryName: string]: string };
}
