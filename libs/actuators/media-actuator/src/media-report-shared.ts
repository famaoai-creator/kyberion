import { resolveThemeColorRole as resolveThemeColorRolePolicy } from '@agent/shared-media/media-theme-role-policy';
import type {
  DocxDesignProtocol,
  DocxLayoutProfile,
  DocxNumberingPolicy,
} from '@agent/core/contracts/docx-protocol';
import type {
  PdfDesignProtocol,
  PdfRenderElement,
  PdfRenderProtocol,
} from '@agent/core/contracts/pdf-protocol';
import { isRecord } from '@agent/core/foundation';
import type { DocumentCompositionPresetResolver, MediaTheme } from './media-document-helpers.js';
import type { MediaBrief } from './media-brief-types.js';
import type { MediaPptxPalette } from './media-layout-design-tokens.js';

export interface MediaReportPipelineDeps {
  resolveNamedTheme: (rootDir: string, preferredTheme?: string) => MediaTheme | null;
  resolveDocumentCompositionPreset: DocumentCompositionPresetResolver;
  resolveDocumentLayoutTemplate: (
    rootDir: string,
    brief: MediaBrief
  ) => { templateId: string; template: DocumentLayoutTemplate };
  resolveSemanticComponentRule: (
    rootDir: string,
    semanticType: string | undefined,
    medium: string,
    component: string
  ) => SemanticComponentRule;
  themeToDocxStyleHints: (
    theme: MediaTheme | null,
    locale?: string
  ) => { headingFont: string; bodyFont: string; accent: string };
  themeToPptxPalette: (theme: MediaTheme | null) => MediaPptxPalette;
  normalizeFontFamily: (input: string) => string;
}

/**
 * DOCX tokens of a report layout template (`document-layouts.json` → `docx`):
 * sizes in half-points, spacing and page geometry in twips.
 */
export interface ReportDocxLayout {
  page?: {
    width?: number;
    height?: number;
    margin_top?: number;
    margin_right?: number;
    margin_bottom?: number;
    margin_left?: number;
    header?: number;
    footer?: number;
  };
  title_font_size?: number;
  section_font_size?: number;
  title_spacing_after?: number;
  section_spacing_before?: number;
  section_spacing_after?: number;
  layout_profile?: DocxLayoutProfile;
  numbering_policy?: DocxNumberingPolicy;
}

/**
 * A template of `document-layouts.json`. The catalog schema leaves templates
 * open, so the report fields are optional and every other field (invoice,
 * tracker) is read by its own builder.
 */
/** Row heights, widths and view settings of a tracker sheet (`document-layouts.json` → tracker `layout`). */
export interface TrackerLayoutTokens {
  title_row_height?: number;
  subtitle_row_height?: number;
  summary_row_height?: number;
  header_row_height?: number;
  data_row_height?: number;
  zoom_scale?: number;
  default_column_width?: number;
  freeze_header?: boolean;
  banded_rows?: boolean;
}

/** A status tone of a tracker: fill colour role and text colour. */
export interface TrackerTone {
  fill?: string;
  text_color?: string;
  bold?: boolean;
}

/** A tracker conditional-format default (status tones, overdue finish). */
export interface TrackerConditionalRule {
  key_column?: string;
  status_column?: string;
  tones?: Record<string, string>;
  done_values?: string[];
  tone?: string;
}

export interface DocumentLayoutTemplate {
  [key: string]: unknown;
  fonts?: { heading?: string; body?: string };
  colors?: {
    primary?: string;
    secondary?: string;
    accent?: string;
    [role: string]: string | undefined;
  };
  docx?: ReportDocxLayout;
  pdf?: ReportPdfLayout;
  body_sections?: unknown[];
  // Tracker (spreadsheet) templates.
  layout?: TrackerLayoutTokens;
  tones?: { default?: string; states?: Record<string, TrackerTone | undefined> };
  validation_defaults?: Record<string, Record<string, unknown> | undefined>;
  conditional_format_defaults?: Record<string, TrackerConditionalRule | undefined>;
}

/**
 * A semantic render-token rule (`semantic-render-tokens.json` →
 * `semantics.<type>.<medium>[.<component>]`): the DOCX component fields and
 * the PDF medium fields. Values of the wrong type are dropped when parsed.
 */
export interface SemanticComponentRule {
  spacing_before?: number;
  spacing_after?: number;
  font_size?: number;
  bold?: boolean;
  italics?: boolean;
  color_role?: string;
  header_color?: string;
  body_x?: string;
  body_font_size_delta?: number;
  block_fill?: string;
  block_opacity?: number;
  callout_fill?: string;
  callout_opacity?: number;
}

const SEMANTIC_RULE_FIELDS = {
  spacing_before: 'number',
  spacing_after: 'number',
  font_size: 'number',
  bold: 'boolean',
  italics: 'boolean',
  color_role: 'string',
  header_color: 'string',
  body_x: 'string',
  body_font_size_delta: 'number',
  block_fill: 'string',
  block_opacity: 'number',
  callout_fill: 'string',
  callout_opacity: 'number',
} as const satisfies Record<keyof SemanticComponentRule, 'number' | 'boolean' | 'string'>;

/** Pick the rule fields of a token record, keeping only values of the declared type. */
export function toSemanticComponentRule(tokens: Record<string, unknown>): SemanticComponentRule {
  const rule: Record<string, unknown> = {};
  for (const [field, type] of Object.entries(SEMANTIC_RULE_FIELDS)) {
    if (typeof tokens[field] === type) rule[field] = tokens[field];
  }
  return rule;
}

type MediaPdfAesthetic = NonNullable<PdfDesignProtocol['aesthetic']>;

/** RGB colour as 0-1 floats, the form PDF content-stream operators take. */
export type PdfRgb = [number, number, number];

/**
 * PDF tokens of a report layout template (`document-layouts.json` → `pdf`):
 * positions and sizes in points, colours as hex strings.
 */
export interface ReportPdfLayout {
  margin_left?: number;
  title_x?: number;
  title_y?: number;
  content_x?: number;
  bullet_x?: number;
  callout_x?: number;
  table_x?: number;
  summary_gap?: number;
  callout_gap?: number;
  table_gap?: number;
  section_gap?: number;
  title_font_size?: number;
  summary_font_size?: number;
  section_font_size?: number;
  table_title_font_size?: number;
  callout_title_font_size?: number;
  body_font_size?: number;
  line_height?: number;
  page_content_top?: number;
  page_content_bottom?: number;
  table?: {
    width?: number;
    header_fill?: string;
    header_text?: string;
    grid_stroke?: string;
    outer_stroke?: string;
    zebra_fill?: string;
    show_zebra?: boolean;
  };
}

/**
 * A text element the report builder places in flow space. The builder does
 * not measure text boxes, so width and height stay unset — the generator's
 * element input (`PdfRenderElement`).
 */
export type MediaReportPdfElement = PdfRenderElement;

/** The report PDF design: generator input (`PdfRenderProtocol`) with the report's metadata. */
export interface MediaReportPdfProtocol extends Omit<PdfRenderProtocol, 'metadata' | 'aesthetic'> {
  metadata: {
    title?: string;
    subject?: string;
    author?: string;
    creationDate?: string;
    composition: unknown;
    generationBoundary: unknown;
    recommendedTheme: string;
    branding: Record<string, unknown>;
    sectionSemantics: unknown[];
  };
  aesthetic: Omit<MediaPdfAesthetic, 'elements' | 'branding'> & {
    elements: MediaReportPdfElement[];
    branding?: NonNullable<MediaPdfAesthetic['branding']> & Record<string, unknown>;
    templateId?: string;
  };
}

export interface MediaReportDocxProtocol extends DocxDesignProtocol {
  metadata: {
    composition: unknown;
    generationBoundary: unknown;
    recommendedTheme: string;
    branding: Record<string, unknown>;
    sectionSemantics: unknown[];
  };
}

export function resolveThemeColorRole(
  palette: MediaPptxPalette,
  accentHex: string,
  role?: string
): string {
  const resolvedRole = resolveThemeColorRolePolicy(role, 'secondary');
  switch (resolvedRole) {
    case 'accent':
      return accentHex || palette.accent1 || '2563EB';
    case 'primary':
      return palette.dk1 || '111827';
    default:
      return palette.dk2 || palette.dk1 || accentHex || '334155';
  }
}

export function hexToPdfRgb(
  hex: string | undefined,
  fallback: [number, number, number]
): [number, number, number] {
  if (!hex || typeof hex !== 'string') return fallback;
  const normalized = hex.replace('#', '').trim();
  if (normalized.length !== 6) return fallback;
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  if ([r, g, b].some((value) => Number.isNaN(value))) return fallback;
  return [r / 255, g / 255, b / 255];
}

/** A callout of a summary-report section (`sections[].callouts[]`). */
export interface ReportBriefCallout {
  title?: string;
  tone?: string;
  body?: string;
}

/** A table of a summary-report section (`sections[].tables[]`). */
export interface ReportBriefTable extends Record<string, unknown> {
  title?: string;
  columns?: unknown[];
  rows?: Array<unknown[] | Record<string, unknown>>;
}

/**
 * A body section of a summary-report brief (`payload.sections[]`). The
 * structured fields (metrics, steps, divider, …) stay on the open record for
 * `normalizeStructuredSection`.
 */
export interface ReportBriefSection extends Record<string, unknown> {
  heading?: string;
  body?: unknown[];
  bullets?: unknown[];
  callouts?: ReportBriefCallout[];
  tables?: ReportBriefTable[];
}

/** The summary-report brief fields the DOCX/PDF report builders read. */
export interface ReportBrief {
  title?: string;
  document_profile?: string;
  layout_template_id?: string;
  locale?: string;
  date?: string;
  client?: string;
  summary?: string;
  payload: {
    title?: string;
    summary?: string;
    date?: string;
    client?: string;
    sections: ReportBriefSection[];
  };
}

/** Outline entry of the report narrative (`buildReportNarrativeOutline` → `toc[]`). */
export interface ReportTocEntry {
  section_id?: string;
  title?: string;
  body?: unknown[];
  layout_key?: string;
  media_kind?: string;
  semantic_type?: string;
}

/** Text field of a brief: strings as-is, finite numbers as their decimal text. */
function briefText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function toReportTable(value: unknown): ReportBriefTable {
  if (!isRecord(value)) return {};
  return {
    ...value,
    title: briefText(value.title),
    columns: Array.isArray(value.columns) ? value.columns : undefined,
    rows: Array.isArray(value.rows)
      ? value.rows.map((row: unknown) => (Array.isArray(row) || isRecord(row) ? row : {}))
      : undefined,
  };
}

function toReportSection(value: unknown): ReportBriefSection {
  if (!isRecord(value)) return {};
  return {
    ...value,
    heading: briefText(value.heading),
    body: Array.isArray(value.body) ? value.body : undefined,
    bullets: Array.isArray(value.bullets) ? value.bullets : undefined,
    callouts: Array.isArray(value.callouts)
      ? value.callouts.map((callout: unknown) =>
          isRecord(callout)
            ? {
                title: briefText(callout.title),
                tone: briefText(callout.tone),
                body: briefText(callout.body),
              }
            : {}
        )
      : undefined,
    tables: Array.isArray(value.tables) ? value.tables.map(toReportTable) : undefined,
  };
}

/**
 * Reads the summary-report fields of a brief. `payload.sections` must be an
 * array (both builders iterate it); entries that are not objects become empty
 * sections and text fields keep strings / numbers only.
 */
export function toReportBrief(brief: MediaBrief): ReportBrief {
  const payload = isRecord(brief.payload) ? brief.payload : undefined;
  if (!payload || !Array.isArray(payload.sections)) {
    throw new Error(
      `summary report: brief.payload.sections is ${payload ? 'not an array' : 'missing'} — the report builders render one block per section | next: pass payload.sections as an array of { heading, body, bullets, callouts, tables } | evidence: payload.sections=${payload ? typeof payload.sections : 'undefined'}`
    );
  }
  return {
    title: briefText(brief.title),
    document_profile: briefText(brief.document_profile),
    layout_template_id: briefText(brief.layout_template_id),
    locale: briefText(brief.locale),
    date: briefText(brief.date),
    summary: briefText(brief.summary),
    client: briefText(brief.client),
    payload: {
      title: briefText(payload.title),
      summary: briefText(payload.summary),
      date: briefText(payload.date),
      client: briefText(payload.client),
      sections: payload.sections.map(toReportSection),
    },
  };
}

/** The report narrative outline the builders read back. */
export interface ReportOutline {
  toc?: ReportTocEntry[];
  generation_boundary?: unknown;
}
