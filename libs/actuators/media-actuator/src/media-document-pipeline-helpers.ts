import { pickStructuredSectionFields } from './media-structured-content.js';
import { logger } from '@agent/core/core';
import {
  checkPptxTextFit,
  type PptxTextFitReport,
} from '@agent/shared-media/native-pptx-engine/protocol-text-fit';
import { assertSafeRepositoryPath, safeMkdir, safeWriteFile } from '@agent/core/secure-io';
import { defineCatalog, isRecord, nowIso } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import { retry } from '@agent/core/async-utils';
import { designDefaultsFromMediaTheme } from '@agent/core/media/native-pptx-engine/design-cascade';
import {
  generateNativeDocx,
  generateNativePdf,
  generateNativePptx,
  generateNativeXlsx,
} from '@agent/shared-media/media-contracts';
import type {
  PdfDesignProtocol,
  PdfPage,
  PdfRenderOptions,
} from '@agent/core/contracts/pdf-protocol';
import type { PptxDesignProtocol, PptxSlide } from '@agent/core/contracts/pptx-protocol';
import type { XlsxDesignProtocol } from '@agent/core/contracts/xlsx-protocol';
import * as path from 'node:path';
import {
  buildMediaGenerationBoundary,
  normalizeInvoiceDocumentBrief,
  type MediaBriefCategory,
  type MediaDocumentCompositionCatalog,
  type MediaGenerationBoundary,
  type MediaTheme,
  type DocumentCompositionPresetResolver,
} from './media-document-helpers.js';
import type {
  MediaReportDocxProtocol,
  MediaReportPdfProtocol,
} from './media-report-pipeline-helpers.js';
import type { DocumentLayoutTemplate } from './media-report-shared.js';
import type { MediaTrackerXlsxProtocol } from './media-spreadsheet-pipeline-helpers.js';
import type { MediaBrief, MediaOutline } from './media-brief-types.js';
import type { MediaOpParams, MediaResolve } from './media-op-params.js';
import type { MediaPipelineContext } from './media-pipeline-context.js';
import { assertPptxPackageWrite, type PptxPackageCheckLevel } from './pptx-package.js';

const DOCUMENT_LAYOUTS_PATH = pathResolver.rootResolve(
  'knowledge/public/design-patterns/media-templates/document-layouts.json'
);
const DOCUMENT_LAYOUTS_SCHEMA_PATH = pathResolver.knowledge(
  'product/schemas/document-layouts.schema.json'
);

interface DocumentLayoutCatalog {
  documents: Record<
    string,
    {
      default_template: string;
      templates: Record<string, DocumentLayoutTemplate>;
    }
  >;
}

interface MediaPptxLayoutFit {
  overflows?: unknown[];
  shrinkCount?: number;
}

export interface MediaPptxSlide extends PptxSlide {
  metadata?: {
    layoutFit?: MediaPptxLayoutFit;
  };
}

export interface MediaPptxLayoutSummary {
  status: 'pass' | 'shrunk' | 'overflow';
  measurementModel: 'deterministic-width-table';
  slideCount: number;
  shrinkCount: number;
  overflowCount: number;
  overflowSlides: Array<{ slideIndex: number; slideId?: string; overflows: unknown[] }>;
}

export interface MediaPptxProtocol extends PptxDesignProtocol {
  slides: MediaPptxSlide[];
  metadata: {
    composition: unknown;
    generationBoundary: unknown;
    promptGuide: unknown[];
    sourceDesign: Record<string, unknown> | null;
    designRecommendations: unknown[];
    layoutDiagnostics?: MediaPptxLayoutSummary;
  };
}

export interface MediaInvoicePdfProtocol extends Omit<PdfDesignProtocol, 'metadata'> {
  metadata: {
    title?: string;
    subject?: string;
    author?: string;
    creationDate?: string;
    composition: Record<string, unknown>;
  };
}

/**
 * A design protocol compiled from a brief, discriminated by `protocolKind`
 * (the render target the compiler chose). Renderers dispatch on the kind.
 */
export type CompiledDesignProtocol =
  | { protocolKind: 'pptx'; protocol: MediaPptxProtocol }
  | { protocolKind: 'docx'; protocol: MediaReportDocxProtocol }
  | { protocolKind: 'pdf'; protocol: MediaReportPdfProtocol }
  | { protocolKind: 'xlsx'; protocol: XlsxDesignProtocol };

/** A compiled protocol with the outline and theme it was compiled from. */
export type CompiledBriefDesign = CompiledDesignProtocol & {
  outline: MediaOutline;
  theme: Record<string, unknown>;
  /** The outline's recommended theme name, when it names one. */
  themeName: string | undefined;
  exportKey: string;
};

const recommendedThemeName = (outline: MediaOutline): string | undefined =>
  typeof outline.recommended_theme === 'string' ? outline.recommended_theme : undefined;

/** Not-applicable layout diagnostics of a non-slide render (text reflows; there is no slide box to overflow). */
export interface DocumentRenderNotApplicable {
  status: 'not_applicable';
  format: 'docx' | 'pdf' | 'xlsx';
  reason: string;
  blockCount?: number;
  pageCount?: number;
  elementCount?: number;
  sheetCount?: number;
  rowCount?: number;
}

/**
 * The render diagnostics of a compiled brief: the PPTX layout summary for
 * decks, and for DOCX / PDF / XLSX an explicit `not_applicable` with the size
 * of what was rendered — never an empty PPTX `pass`.
 */
export function summarizeCompiledRender(
  compiled: CompiledDesignProtocol
): MediaPptxLayoutSummary | DocumentRenderNotApplicable {
  const reason = 'layout overflow is measured on PPTX slide boxes only';
  switch (compiled.protocolKind) {
    case 'pptx':
      return (
        recordedLayoutDiagnostics(compiled.protocol) || summarizeMediaPptxLayout(compiled.protocol)
      );
    case 'docx':
      return {
        status: 'not_applicable',
        format: 'docx',
        reason,
        blockCount: compiled.protocol.body.length,
      };
    case 'pdf':
      return {
        status: 'not_applicable',
        format: 'pdf',
        reason,
        pageCount: compiled.protocol.content?.pages.length ?? 0,
        elementCount: compiled.protocol.aesthetic.elements.length,
      };
    case 'xlsx':
      return {
        status: 'not_applicable',
        format: 'xlsx',
        reason,
        sheetCount: compiled.protocol.sheets.length,
        rowCount: compiled.protocol.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0),
      };
  }
}

/** Render options `generate_document` passes through (`params.options` + `package_check`). */
export interface CompiledProtocolRenderOptions extends PdfRenderOptions {
  allow_layout_overflow?: boolean;
  package_check?: PptxPackageCheckLevel;
}

const documentLayoutCatalog = defineCatalog<DocumentLayoutCatalog>({
  id: 'document-layouts',
  path: DOCUMENT_LAYOUTS_PATH,
  schema: DOCUMENT_LAYOUTS_SCHEMA_PATH,
});

export interface MediaDocumentPipelineDeps {
  resolveNamedTheme: (rootDir: string, preferredTheme?: string) => MediaTheme | null;
  loadDocumentCompositionCatalog: (rootDir: string) => MediaDocumentCompositionCatalog;
  buildPptxSlideFromPattern: (
    rootDir: string,
    data: Record<string, unknown>,
    idx: number,
    theme: Record<string, unknown>,
    pattern: Record<string, unknown>,
    activeMaster: Record<string, unknown>,
    canvas: Record<string, unknown>
  ) => MediaPptxSlide;
  buildProposalNarrativeOutline: (rootDir: string, brief: MediaBrief) => MediaOutline;
  buildReportNarrativeOutline: (
    rootDir: string,
    brief: MediaBrief,
    resolvePreset: DocumentCompositionPresetResolver,
    applyTemplate: (
      template: Record<string, unknown>,
      tokens: Record<string, string>,
      fallback?: string
    ) => string
  ) => MediaOutline;
  buildSpreadsheetNarrativeOutline: (
    rootDir: string,
    brief: MediaBrief,
    resolvePreset: DocumentCompositionPresetResolver
  ) => MediaOutline;
  buildDiagramNarrativeOutline: (
    rootDir: string,
    brief: MediaBrief,
    resolvePreset: DocumentCompositionPresetResolver
  ) => MediaOutline;
  buildReportDocxProtocol: (rootDir: string, brief: MediaBrief) => MediaReportDocxProtocol;
  buildReportPdfProtocol: (rootDir: string, brief: MediaBrief) => MediaReportPdfProtocol;
  buildTrackerSpreadsheetProtocol: (rootDir: string, brief: MediaBrief) => MediaTrackerXlsxProtocol;
  buildDocumentPdfProtocol: (rawBrief: MediaBrief) => MediaInvoicePdfProtocol;
  normalizeXlsxDesignProtocol: (protocol: unknown) => XlsxDesignProtocol;
  resolveDocumentLayoutTemplate: (
    rootDir: string,
    brief: MediaBrief
  ) => { templateId: string; template: DocumentLayoutTemplate };
  resolveDocumentCompositionPreset: DocumentCompositionPresetResolver;
  applyCompositionTemplate: (
    template: Record<string, unknown>,
    tokens: Record<string, string>,
    fallback?: string
  ) => string;
  buildMediaGenerationBoundary: (outline: MediaOutline) => MediaGenerationBoundary;
  normalizeBriefForCategory: (rootDir: string, input: MediaBrief) => MediaBrief;
  resolveMediaBriefCategory: (input: MediaBrief) => MediaBriefCategory;
  generateDrawioDocument: (
    graph: Record<string, unknown>,
    options: { title: string; theme: Record<string, unknown>; iconMap: unknown; iconRoot?: string }
  ) => string;
}

export function assertMediaProtocolLayoutReady(
  protocol: object,
  options: { allowLayoutOverflow?: boolean } = {}
): void {
  const metadata =
    'metadata' in protocol && isRecord(protocol.metadata) ? protocol.metadata : undefined;
  const diagnostics = isRecord(metadata?.layoutDiagnostics)
    ? metadata.layoutDiagnostics
    : undefined;
  if (!diagnostics || diagnostics.status !== 'overflow' || options.allowLayoutOverflow === true) {
    return;
  }
  const slides = Array.isArray(diagnostics.overflowSlides)
    ? diagnostics.overflowSlides
        .map((slide: unknown) => {
          const entry = isRecord(slide) ? slide : {};
          return `slide ${entry.slideIndex}${entry.slideId ? ` (${entry.slideId})` : ''}`;
        })
        .join(', ')
    : 'unknown slide';
  throw new Error(
    `[MEDIA_LAYOUT] PPTX layout overflow detected in ${slides}. ` +
      'Shorten the brief or split the content, or explicitly set allow_layout_overflow=true for review-only output.'
  );
}

export type MediaTextFitLevel = 'error' | 'warn' | 'never';

/**
 * Measure every text box of a protocol (protocol-text-fit) and gate on it.
 *
 * The builder-recorded layoutDiagnostics only exist for brief / HTML decks; a
 * hand-authored or template-derived protocol has none, which is how labels
 * that wrapped and body text that ran out of its box passed pptx_render. This
 * measures any protocol from its elements. `level` follows package_check:
 * error = fail on overflow, warn = fail on overflow or unexpected_wrap,
 * never = report only. Issues are always logged; allow_layout_overflow keeps
 * its meaning (review-only output never fails).
 */
export function enforceMediaPptxTextFit(
  protocol: unknown,
  options: { op: string; level?: unknown; allowLayoutOverflow?: boolean }
): PptxTextFitReport {
  const level = String(options.level ?? 'never');
  if (!['error', 'warn', 'never'].includes(level)) {
    throw new Error(
      `${options.op}: text_fit '${level}' is not supported — the gate level is ambiguous | next: use error, warn or never | evidence: text_fit=${level}`
    );
  }
  const report = checkPptxTextFit(protocol as PptxDesignProtocol);
  for (const issue of report.issues.slice(0, 12)) {
    logger.warn(
      `[MEDIA_TEXT_FIT] ${options.op}: slide ${issue.slideIndex} element ${issue.elementIndex} ${issue.kind} — text needs more space | next: shorten the text, widen / heighten the box or lower the size | evidence: ${issue.lines} line(s) at ${issue.fontSizePt}pt`
    );
  }
  if (report.issues.length > 12) {
    logger.warn(
      `[MEDIA_TEXT_FIT] ${options.op}: ${report.issues.length - 12} more text-fit issue(s)`
    );
  }
  const failing = report.issues.filter((issue) =>
    level === 'never' ? false : level === 'warn' ? true : issue.severity === 'error'
  );
  if (failing.length > 0 && options.allowLayoutOverflow !== true) {
    throw new Error(
      `[MEDIA_TEXT_FIT] ${options.op}: ${failing.length} text box(es) at or above '${level}' do not hold their text — the rendered deck would wrap or overflow | next: shorten the text, enlarge the box or lower the size; rerun with text_fit: never (or allow_layout_overflow: true) to inspect | evidence: ${failing
        .slice(0, 6)
        .map((issue) => `slide ${issue.slideIndex} element ${issue.elementIndex} ${issue.kind}`)
        .join('; ')}`
    );
  }
  return report;
}

/**
 * The layout summary a builder recorded on `protocol.metadata.layoutDiagnostics`
 * (brief and HTML decks), else undefined.
 */
export function recordedLayoutDiagnostics(protocol: object): MediaPptxLayoutSummary | undefined {
  const metadata = 'metadata' in protocol ? protocol.metadata : undefined;
  if (!isRecord(metadata)) return undefined;
  const diagnostics = metadata.layoutDiagnostics;
  return isMediaPptxLayoutSummary(diagnostics) ? diagnostics : undefined;
}

function isMediaPptxLayoutSummary(value: unknown): value is MediaPptxLayoutSummary {
  return (
    isRecord(value) &&
    (value.status === 'pass' || value.status === 'shrunk' || value.status === 'overflow') &&
    Array.isArray(value.overflowSlides)
  );
}

export function summarizeMediaPptxLayout(protocol: {
  slides?: MediaPptxSlide[];
}): MediaPptxLayoutSummary {
  const slides = Array.isArray(protocol.slides) ? protocol.slides : [];
  const overflowSlides = slides.flatMap((slide, index) => {
    const overflows = slide.metadata?.layoutFit?.overflows;
    return Array.isArray(overflows) && overflows.length > 0
      ? [{ slideIndex: index + 1, slideId: slide.id, overflows }]
      : [];
  });
  const shrinkCount = slides.reduce(
    (sum, slide) => sum + Number(slide.metadata?.layoutFit?.shrinkCount || 0),
    0
  );
  const overflowCount = overflowSlides.reduce((sum, slide) => sum + slide.overflows.length, 0);
  return {
    status: overflowCount > 0 ? 'overflow' : shrinkCount > 0 ? 'shrunk' : 'pass',
    measurementModel: 'deterministic-width-table',
    slideCount: slides.length,
    shrinkCount,
    overflowCount,
    overflowSlides,
  };
}

export function createMediaDocumentPipelineHelpers(deps: MediaDocumentPipelineDeps) {
  function resolveDocumentCompositionPreset(
    rootDir: string,
    brief: MediaBrief
  ): ReturnType<DocumentCompositionPresetResolver> {
    return deps.resolveDocumentCompositionPreset(rootDir, brief);
  }

  function buildOutlineDrivenPptxProtocol(
    rootDir: string,
    outline: MediaOutline
  ): { protocol: MediaPptxProtocol; theme: Record<string, unknown>; themeName: string } {
    const theme = deps.resolveNamedTheme(rootDir, outline.recommended_theme as string | undefined);
    const themeColors = theme?.colors || theme?.theme?.colors || {};
    const canvas = { w: 10, h: 5.625 };
    const contentData = outline.toc.map((entry: Record<string, unknown>) => ({
      id: entry.section_id || entry.id,
      title: entry.title,
      body: Array.isArray(entry.body) ? entry.body : [entry.objective].filter(Boolean),
      subtitle: entry.objective,
      eyebrow: entry.eyebrow,
      visual: entry.visual || entry.supporting_visual,
      media_kind: entry.media_kind,
      layout_key: entry.layout_key,
      semantic_type: entry.semantic_type,
      speaker_notes: entry.speaker_notes ?? entry.notes,
      ...pickStructuredSectionFields(entry),
      composition: entry.composition,
      columns: entry.columns,
      checklist: entry.checklist,
      cta: entry.cta,
      quote: entry.quote,
      image: entry.image,
      design_system_id: outline.design_system_id,
      branding: outline.branding || {},
    }));
    if (
      !contentData.some((entry: Record<string, unknown>) =>
        ['contents'].includes(String(entry.id || entry.section_id || '').toLowerCase())
      )
    ) {
      const contentsEntry = Array.isArray(outline.toc)
        ? outline.toc.find(
            (entry: Record<string, unknown>) => String(entry.section_id || '') === 'contents'
          )
        : null;
      if (contentsEntry && Array.isArray(contentsEntry.body) && contentsEntry.body.length > 0) {
        const contentsSlide = {
          title: contentsEntry.title || 'Contents',
          body: contentsEntry.body,
          subtitle: contentsEntry.objective || 'Document navigation',
          visual: 'outline navigation',
          media_kind: 'contents',
          layout_key: 'doc-contents',
          // An index, not a summary — see buildDocumentContentsSection.
          semantic_type: 'contents',
          design_system_id: outline.design_system_id,
          branding: outline.branding || {},
          id: 'contents',
        };
        const insertAt =
          contentData.length > 0 && String(contentData[0]?.layout_key || '').includes('cover')
            ? 1
            : 0;
        contentData.splice(insertAt, 0, contentsSlide as never);
      }
    }
    const protocol: MediaPptxProtocol = {
      version: '3.0.0',
      generatedAt: nowIso(),
      metadata: {
        composition: outline,
        generationBoundary:
          outline.generation_boundary || deps.buildMediaGenerationBoundary(outline),
        promptGuide: (outline.prompt_guide as unknown[]) || [],
        sourceDesign: (outline.source_design as Record<string, unknown> | undefined) || null,
        designRecommendations: (outline.design_recommendations as unknown[]) || [],
      },
      canvas,
      theme: {
        dk1: (themeColors.primary || '#000000').replace('#', ''),
        dk2: (themeColors.secondary || themeColors.text || '#44546A').replace('#', ''),
        lt1: (themeColors.background || '#FFFFFF').replace('#', ''),
        lt2: (themeColors.background || '#E7E6E6').replace('#', ''),
        accent1: (themeColors.accent || '#38BDF8').replace('#', ''),
        accent2: (themeColors.secondary || '#334155').replace('#', ''),
      },
      master: { elements: [] },
      // LE-01/LE-02: brief-driven protocols opt into the engine design cascade
      // with tenant/theme-derived defaults, so elements the slide builder
      // leaves unstyled get the same fills as every other render path.
      designDefaults: designDefaultsFromMediaTheme({
        colors: themeColors,
        fonts: theme?.fonts || theme?.theme?.fonts || {},
        typography: theme?.typography || theme?.theme?.typography,
      }),
      slides: contentData.map((data: Record<string, unknown>, idx: number) =>
        deps.buildPptxSlideFromPattern(
          rootDir,
          data,
          idx,
          theme,
          { page_layouts: {} },
          null,
          canvas
        )
      ),
    };
    protocol.metadata.layoutDiagnostics = summarizeMediaPptxLayout(protocol);
    return { protocol, theme, themeName: outline.recommended_theme as string };
  }

  function buildPresentationPptxProtocol(
    rootDir: string,
    brief: MediaBrief
  ): {
    protocol: MediaPptxProtocol;
    outline: MediaOutline;
    theme: Record<string, unknown>;
    themeName: string;
  } {
    const outline = deps.buildProposalNarrativeOutline(rootDir, brief);
    const compiled = buildOutlineDrivenPptxProtocol(rootDir, outline);
    return { ...compiled, outline };
  }

  function buildOutlineFromNormalizedBrief(
    rootDir: string,
    category: 'presentation' | 'document' | 'spreadsheet' | 'diagram',
    brief: MediaBrief
  ): MediaOutline {
    const outlineBuilders: Record<
      MediaBriefCategory,
      (builderRootDir: string, builderBrief: MediaBrief) => MediaOutline
    > = {
      presentation: deps.buildProposalNarrativeOutline,
      document: (builderRootDir: string, builderBrief: MediaBrief) =>
        deps.buildReportNarrativeOutline(
          builderRootDir,
          builderBrief,
          deps.resolveDocumentCompositionPreset,
          deps.applyCompositionTemplate
        ),
      spreadsheet: (builderRootDir: string, builderBrief: MediaBrief) =>
        deps.buildSpreadsheetNarrativeOutline(
          builderRootDir,
          builderBrief,
          deps.resolveDocumentCompositionPreset
        ),
      diagram: (builderRootDir: string, builderBrief: MediaBrief) =>
        deps.buildDiagramNarrativeOutline(
          builderRootDir,
          builderBrief,
          deps.resolveDocumentCompositionPreset
        ),
    };
    return outlineBuilders[category](rootDir, brief);
  }

  function buildCompiledBriefContext(input: {
    rootDir: string;
    ctx: MediaPipelineContext;
    rawBrief: MediaBrief;
    exportAs?: string;
    briefContextKey?: string;
  }): MediaPipelineContext {
    const normalizedBrief = deps.normalizeBriefForCategory(input.rootDir, input.rawBrief);
    const compiled = compileBriefToDesignProtocol(input.rootDir, normalizedBrief);
    return {
      ...input.ctx,
      active_theme:
        input.ctx.active_theme ||
        deps.resolveNamedTheme(input.rootDir, compiled.themeName) ||
        input.ctx.active_theme,
      active_theme_name: input.ctx.active_theme_name || compiled.themeName,
      [input.exportAs || compiled.exportKey]: compiled.protocol,
      ...(input.briefContextKey ? { [input.briefContextKey]: normalizedBrief } : {}),
      document_outline: compiled.outline,
    };
  }

  async function renderCompiledProtocol(
    compiled: CompiledDesignProtocol,
    outPath: string,
    options: CompiledProtocolRenderOptions = {}
  ): Promise<void> {
    // Only the pptx compilers record layoutDiagnostics.
    if (compiled.protocolKind === 'pptx') {
      assertMediaProtocolLayoutReady(compiled.protocol, {
        allowLayoutOverflow: options.allow_layout_overflow === true,
      });
    }
    safeMkdir(path.dirname(outPath), { recursive: true });
    switch (compiled.protocolKind) {
      case 'pptx': {
        const protocol = compiled.protocol;
        await retry(
          async () =>
            generateNativePptx(protocol, outPath, {
              // Brief renders have no source deck: any structural error blocks the write.
              beforeWrite: (buffer) =>
                void assertPptxPackageWrite(buffer, 'pptx brief render', {
                  level: options.package_check ?? 'error',
                }),
            }),
          { maxRetries: 2 }
        );
        return;
      }
      case 'xlsx': {
        const protocol = deps.normalizeXlsxDesignProtocol(compiled.protocol);
        await retry(async () => generateNativeXlsx(protocol, outPath), { maxRetries: 2 });
        return;
      }
      case 'docx': {
        const protocol = compiled.protocol;
        await retry(async () => generateNativeDocx(protocol, outPath), { maxRetries: 2 });
        return;
      }
      case 'pdf': {
        const protocol = compiled.protocol;
        await retry(async () => generateNativePdf(protocol, outPath, options), { maxRetries: 2 });
        return;
      }
      default: {
        const unknownKind: never = compiled;
        throw new Error(
          `Unsupported generated protocol kind: ${String((unknownKind as { protocolKind?: unknown }).protocolKind)}`
        );
      }
    }
  }

  async function renderDiagramDocumentBrief(
    rootDir: string,
    brief: MediaBrief,
    outPath: string,
    params: MediaOpParams,
    ctx: MediaPipelineContext,
    resolve: MediaResolve
  ): Promise<void> {
    const iconMap = await import('./media-diagram-helpers.js').then((mod) =>
      mod.resolveDrawioIconMap(rootDir, params, resolve)
    );
    const loadFallbackDrawioTheme = await import('./media-diagram-helpers.js').then(
      (mod) => mod.loadFallbackDrawioTheme
    );
    safeMkdir(path.dirname(outPath), { recursive: true });
    const ctxTheme = ctx.active_theme;
    const activeTheme = isRecord(ctxTheme)
      ? ctxTheme
      : loadFallbackDrawioTheme(rootDir, brief.layout_template_id, () => ({}));
    const document = deps.generateDrawioDocument(brief.payload?.graph as Record<string, unknown>, {
      title: String(brief.payload?.title || brief.title || 'Diagram'),
      theme: activeTheme,
      iconMap,
      iconRoot: params.icon_root
        ? assertSafeRepositoryPath(
            path.resolve(rootDir, String(resolve(params.icon_root) || '').trim()),
            { allowMissingLeaf: true }
          )
        : undefined,
    });
    safeWriteFile(outPath, document);
  }

  function resolveObjectInput(
    ctx: MediaPipelineContext,
    params: MediaOpParams,
    resolve: MediaResolve,
    defaults: {
      paramKey?: string;
      fromKey?: string;
      opName: string;
    }
  ): MediaBrief {
    const fromKey = String(resolve(defaults.fromKey || 'last_json'));
    const inline = defaults.paramKey ? params[defaults.paramKey] : undefined;
    const value = isRecord(inline) ? inline : ctx[fromKey];
    if (!isRecord(value)) {
      throw new Error(`${defaults.opName} could not find context key: ${fromKey}`);
    }
    return value;
  }

  function resolveDocumentLayoutTemplate(
    rootDir: string,
    brief: MediaBrief
  ): { templateId: string; template: DocumentLayoutTemplate } {
    const catalogPath = assertSafeRepositoryPath(
      path.resolve(
        rootDir,
        'knowledge/public/design-patterns/media-templates/document-layouts.json'
      ),
      { allowMissingLeaf: true }
    );
    let catalog: DocumentLayoutCatalog;
    try {
      catalog = documentLayoutCatalog.load();
    } catch (error) {
      if (String(error).includes('Catalog document-layouts is missing:')) {
        throw new Error(`Document layout catalog not found: ${catalogPath}`);
      }
      throw error;
    }
    const documentType = brief.document_type || 'invoice';
    const documentCatalog = catalog.documents?.[documentType];
    if (!documentCatalog) {
      throw new Error(`Document layout family not found: ${documentType}`);
    }
    const templateId = brief.layout_template_id || documentCatalog.default_template;
    const template = documentCatalog.templates?.[templateId];
    if (!template) {
      throw new Error(`Document layout template not found: ${templateId}`);
    }
    return { templateId, template };
  }

  function formatJpy(value: number): string {
    return new Intl.NumberFormat('ja-JP', {
      style: 'currency',
      currency: 'JPY',
      maximumFractionDigits: 0,
    }).format(Math.round(value));
  }

  function applyRounding(value: number, mode: string): number {
    switch (mode) {
      case 'floor':
        return Math.floor(value);
      case 'ceil':
        return Math.ceil(value);
      default:
        return Math.round(value);
    }
  }

  type Rgb = [number, number, number];
  interface LayoutTextElement {
    type: 'text' | 'heading';
    x: number;
    y: number;
    width: number;
    height: number;
    text: string;
    fontSize: number;
    color?: Rgb;
    page: number;
  }
  /** document-layouts catalog block geometry + per-section typography hints. */
  interface InvoiceLayoutBlock {
    x: number;
    y: number;
    width: number;
    height: number;
    name_font_size?: number;
    name_line_height?: number;
    body_max_units?: number;
    body_line_limit?: number;
    body_font_size?: number;
    body_line_height?: number;
    header_height?: number;
    row_height?: number;
    columns?: number[];
    headers?: string[];
    description_max_units?: number;
    description_x?: number;
    quantity_x?: number;
    unit_price_x?: number;
    tax_rate_x?: number;
    top?: number;
    header_font_size?: number;
    amount_font_size?: number;
    label_font_size?: number;
    label_x?: number;
    label_y?: number;
    amount_x?: number;
    value_x?: number;
    value_y?: number;
    value_font_size?: number;
  }
  interface InvoiceLayoutTemplate {
    blocks?: Record<string, InvoiceLayoutBlock | undefined>;
    labels?: Record<string, string | undefined>;
    colors?: Record<string, Rgb | undefined>;
    page?: { left?: number; right?: number; width?: number; height?: number };
  }
  interface InvoiceItem {
    description?: string;
    quantity?: number;
    unit?: string;
    unit_price?: number;
    unit_price_ex_tax?: number;
    tax_rate?: number;
    reduced_tax_rate?: boolean;
    service_period?: string;
    transaction_note?: string;
  }
  type LayoutVector = {
    shape:
      | { kind: 'rect'; x: number; y: number; width: number; height: number }
      | { kind: 'line'; x1: number; y1: number; x2: number; y2: number };
    fillColor?: Rgb;
    strokeColor?: Rgb;
    lineWidth?: number;
  };
  const LAYOUT_TEXT_COLOR: Rgb = [0.12, 0.12, 0.12];

  function wrapByUnits(text: string, maxUnits: number): string[] {
    if (!text) return [];
    const out: string[] = [];
    let cur = '';
    for (const ch of String(text)) {
      cur += ch;
      if ([...cur].length >= maxUnits) {
        out.push(cur);
        cur = '';
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  /**
   * Apply a document-layouts template (`blocks`/`labels`/`colors`) to invoice
   * data: produces positioned text elements and vector shapes for the
   * aesthetic-elements render path. Sections whose template block or label is
   * absent are skipped; the plain `source.body` remains the text fallback.
   */
  function buildInvoiceLayoutArtifacts(args: {
    template: InvoiceLayoutTemplate;
    brief: MediaBrief;
    items: InvoiceItem[];
    grouped: Map<number, { taxableAmount: number; taxAmount: number }>;
    subtotal: number;
    totalTax: number;
    totalAmount: number;
  }): { elements: LayoutTextElement[]; page: PdfPage } | null {
    const { template, brief, items, grouped, subtotal, totalTax, totalAmount } = args;
    const B = template.blocks;
    if (!B || typeof B !== 'object') return null;
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    const L = template.labels || {};
    const colors = template.colors || {};
    const accent = colors.accent || LAYOUT_TEXT_COLOR;
    const light = colors.light || ([0.96, 0.97, 0.98] as Rgb);
    const border = colors.border || ([0.7, 0.75, 0.8] as Rgb);
    const left = template.page?.left ?? 48;
    const right = template.page?.right ?? (template.page?.width ?? 595) - 48;
    const pageW = template.page?.width ?? 595;
    const pageH = template.page?.height ?? 842;

    const elements: LayoutTextElement[] = [];
    const vectors: LayoutVector[] = [];
    const T = (
      x: number,
      y: number,
      text: string,
      fontSize: number,
      color: Rgb = LAYOUT_TEXT_COLOR,
      type: 'text' | 'heading' = 'text'
    ) =>
      elements.push({
        type,
        x,
        y,
        width: text.length * fontSize * 0.55,
        height: fontSize * 1.3,
        text,
        fontSize,
        color,
        page: 0,
      });

    // ── Header: title, meta, divider ──────────────────────────────
    if (L.title) T(left, 26, L.title, 22, accent, 'heading');
    const meta: Array<[string | undefined, unknown]> = [
      [L.invoice_number, brief.invoice_number],
      [L.issue_date, brief.issue_date],
      [L.due_date, brief.due_date],
      [L.subject, brief.subject],
    ];
    meta.forEach(([k, v], i) => {
      if (k && v) T(left + (right - left) * 0.58, 24 + i * 14, `${k}: ${v}`, 9);
    });
    vectors.push({
      shape: { kind: 'line', x1: left, y1: 92, x2: right, y2: 92 },
      strokeColor: accent,
      lineWidth: 1.6,
    });

    // ── Recipient / issuer boxes ──────────────────────────────────
    const box = (
      blk: InvoiceLayoutBlock | undefined,
      label: string | undefined,
      name: string,
      lines: string[]
    ) => {
      if (!blk || !label) return;
      T(blk.x, blk.y - 10, label, 9, accent);
      vectors.push({
        shape: { kind: 'rect', x: blk.x, y: blk.y, width: blk.width, height: blk.height },
        fillColor: light,
        strokeColor: border,
        lineWidth: 0.8,
      });
      if (name) T(blk.x + 8, blk.y + 16, name, blk.name_font_size || 11);
      let ly = blk.y + 16 + (blk.name_line_height || 15);
      let count = 0;
      for (const raw of lines) {
        if (!raw) continue;
        for (const w of wrapByUnits(raw, blk.body_max_units || 40)) {
          if (count >= (blk.body_line_limit ?? 99)) return;
          T(blk.x + 8, ly, w, blk.body_font_size || 9);
          ly += blk.body_line_height || 13;
          count++;
        }
      }
    };
    box(B.recipient, L.section_recipient, str(brief.recipient?.name), [
      str(brief.recipient?.department),
      brief.recipient?.contact ? `担当: ${brief.recipient.contact}` : '',
      str(brief.recipient?.address),
    ]);
    box(B.issuer, L.section_issuer, str(brief.issuer?.name), [
      brief.issuer?.registration_number ? `登録番号: ${brief.issuer.registration_number}` : '',
      brief.issuer?.postal_code ? `郵便番号: ${brief.issuer.postal_code}` : '',
      str(brief.issuer?.address),
      brief.issuer?.contact ? `担当: ${brief.issuer.contact}` : '',
      brief.issuer?.phone ? `電話: ${brief.issuer.phone}` : '',
      // i18n-exempt: JP qualified-invoice document content, not UI copy
      brief.issuer?.email ? `メール: ${brief.issuer.email}` : '',
    ]);

    // ── Amount band ───────────────────────────────────────────────
    const a = B.amount;
    if (a) {
      vectors.push({
        shape: { kind: 'rect', x: a.x, y: a.y, width: a.width, height: a.height },
        fillColor: light,
        strokeColor: accent,
        lineWidth: 1.2,
      });
      if (L.amount_due)
        T(
          a.label_x ?? a.x + 8,
          a.label_y ?? a.y + 20,
          L.amount_due,
          a.label_font_size || 12,
          accent
        );
      T(
        a.value_x ?? a.x + a.width - 140,
        a.value_y ?? a.y + 22,
        formatJpy(totalAmount),
        a.value_font_size || 18,
        LAYOUT_TEXT_COLOR,
        'heading'
      );
    }

    // ── Items table ───────────────────────────────────────────────
    const tb = B.table;
    let cursorY = a ? a.y + a.height + 24 : 320;
    if (tb) {
      const cols = [tb.description_x, tb.quantity_x, tb.unit_price_x, tb.tax_rate_x, tb.amount_x];
      const headers = [
        L.table_description,
        L.table_quantity,
        L.table_unit_price,
        L.table_tax_rate,
        L.table_amount,
      ];
      const ty = tb.top ?? cursorY;
      const rowH = tb.row_height || 22;
      vectors.push({
        shape: { kind: 'rect', x: left, y: ty, width: right - left, height: rowH },
        fillColor: accent,
      });
      headers.forEach((h, i) => {
        const col = cols[i];
        if (h && col != null)
          T(col + 4, ty + rowH * 0.68, h, tb.header_font_size || 10, [1, 1, 1] as Rgb);
      });
      let cy = ty + rowH;
      for (const it of items) {
        const desc = `${it.description || ''}${it.reduced_tax_rate ? ' ※' : ''}`;
        T(
          (cols[0] ?? left) + 4,
          cy + rowH * 0.68,
          wrapByUnits(desc, tb.description_max_units || 28)[0] || '',
          tb.body_font_size || 9
        );
        if (cols[1] != null)
          T(
            cols[1] + 4,
            cy + rowH * 0.68,
            `${it.quantity ?? ''}${it.unit || ''}`,
            tb.body_font_size || 9
          );
        if (cols[2] != null)
          T(
            cols[2] + 4,
            cy + rowH * 0.68,
            formatJpy(Number(it.unit_price_ex_tax || 0)),
            tb.body_font_size || 9
          );
        if (cols[3] != null)
          T(cols[3] + 4, cy + rowH * 0.68, `${it.tax_rate ?? ''}%`, tb.body_font_size || 9);
        if (cols[4] != null)
          T(
            cols[4] + 4,
            cy + rowH * 0.68,
            formatJpy(Number(it.quantity || 0) * Number(it.unit_price_ex_tax || 0)),
            tb.body_font_size || 9
          );
        cy += rowH;
        vectors.push({
          shape: { kind: 'line', x1: left, y1: cy, x2: right, y2: cy },
          strokeColor: border,
          lineWidth: 0.4,
        });
      }
      vectors.push({
        shape: { kind: 'rect', x: left, y: ty, width: right - left, height: cy - ty },
        strokeColor: border,
        lineWidth: 0.8,
      });
      const periods = [...new Set(items.map((i) => i.service_period).filter(Boolean))].join('、');
      if (periods) T(left + 4, cy + 14, `※ ${periods}`, 8);
      cursorY = cy + (periods ? 30 : 16);
    }

    // ── Tax summary + totals (left) / payment (right) ────────────
    const ts = B.tax_summary;
    if (ts && L.section_tax_summary) {
      T(ts.x ?? left, cursorY, L.section_tax_summary, 10, accent);
      let sy = cursorY + 16;
      for (const [rate, g] of [...grouped.entries()].sort((x, y) => x[0] - y[0])) {
        T(
          (ts.x ?? left) + 4,
          sy,
          `${rate}%対象: ${formatJpy(g.taxableAmount)} / 税額: ${formatJpy(g.taxAmount)}`,
          9
        );
        sy += 14;
      }
      T((ts.x ?? left) + 4, sy + 4, `小計(税抜): ${formatJpy(subtotal)}`, 9);
      T((ts.x ?? left) + 4, sy + 18, `消費税額計: ${formatJpy(totalTax)}`, 9);
      T(
        (ts.x ?? left) + 4,
        sy + 34,
        `${L.section_totals || '合計'}: ${formatJpy(totalAmount)}`,
        11,
        accent,
        'heading'
      );
    }

    const pay = B.payment;
    const payment = (brief.payment ?? null) as Record<string, unknown> | null;
    const paymentLines = payment
      ? [
          payment.method ? `方法: ${payment.method}` : '',
          `${payment.bank_name || ''} ${payment.branch_name || ''}`.trim(),
          `${payment.account_type || ''} ${payment.account_number || ''}`.trim(),
          payment.account_name ? `口座名義: ${payment.account_name}` : '',
          str(payment.transfer_fee_policy),
        ].filter(Boolean)
      : [];
    if (pay && L.section_payment && paymentLines.length) {
      T(pay.x ?? right - 235, cursorY, L.section_payment, 10, accent);
      paymentLines.forEach((ln, i) => T((pay.x ?? right - 235) + 4, cursorY + 16 + i * 14, ln, 9));
    }

    // ── Notes + compliance ────────────────────────────────────────
    const nb = B.notes;
    const notesArr: string[] = Array.isArray(brief.notes)
      ? brief.notes.map(String)
      : brief.notes
        ? [String(brief.notes)]
        : [];
    let ny = Math.max(
      cursorY + (ts ? (ts.height ?? 82) : 60),
      cursorY + 16 + paymentLines.length * 14 + 16
    );
    if (notesArr.length && L.section_notes) {
      T(left, ny, L.section_notes, 10, accent);
      ny += 16;
      for (const n of notesArr) {
        for (const w of wrapByUnits(n, nb?.body_max_units || 48)) {
          T(left + 4, ny, w, nb?.body_font_size || 9);
          ny += nb?.body_line_height || 14;
        }
      }
      ny += 10;
    }
    const complianceLabel = L.section_compliance || L.invoice_requirements;
    if (complianceLabel) {
      T(left, ny, complianceLabel, 10, accent);
      ny += 16;
      const complianceText =
        // i18n-exempt: statutory JP qualified-invoice clause rendered into the document
        '発行者の氏名及び登録番号、取引年月日、取引内容、税率ごとの対価の額、税率、消費税額、書類の交付を受ける事業者の氏名。';
      for (const w of wrapByUnits(complianceText, nb?.body_max_units || 48)) {
        T(left + 4, ny, w, nb?.body_font_size || 9);
        ny += nb?.body_line_height || 14;
      }
    }

    const page: PdfPage = {
      pageNumber: 1,
      width: pageW,
      height: pageH,
      text: '',
      elements: elements.map((el) => ({
        type: el.type,
        x: el.x,
        y: el.y,
        width: el.width,
        height: el.height,
        text: el.text,
        fontSize: el.fontSize,
        page: el.page,
        ...(el.color ? { color: el.color as [number, number, number] } : {}),
      })),
      vectors: vectors.map((v) => ({
        shape: v.shape,
        fillColor: v.fillColor,
        strokeColor: v.strokeColor,
        lineWidth: v.lineWidth,
      })),
    };
    return { elements, page };
  }

  function buildDocumentPdfProtocol(rawBrief: MediaBrief): MediaInvoicePdfProtocol {
    const brief = normalizeInvoiceDocumentBrief(rawBrief);
    if (brief.document_type !== 'invoice') {
      throw new Error(
        `Unsupported document_type for document_pdf_from_brief: ${brief.document_type}`
      );
    }
    if (brief.render_target && brief.render_target !== 'pdf') {
      throw new Error(
        `Unsupported render_target for document_pdf_from_brief: ${brief.render_target}`
      );
    }
    if (brief.document_profile !== 'qualified-invoice') {
      throw new Error(`Unsupported invoice document_profile: ${brief.document_profile}`);
    }

    const { template, templateId } = resolveDocumentLayoutTemplate(pathResolver.rootDir(), brief);
    const items: InvoiceItem[] = Array.isArray(brief.items) ? brief.items : [];
    if (items.length === 0) {
      throw new Error('document_pdf_from_brief requires at least one invoice item.');
    }

    const grouped = new Map<number, { taxableAmount: number; taxAmount: number }>();
    const roundingMode = typeof brief.tax_rounding === 'string' ? brief.tax_rounding : 'round';
    let subtotal = 0;

    const itemLines = items.map((item, index) => {
      const quantity = Number(item.quantity || 0);
      const unitPrice = Number(item.unit_price_ex_tax || 0);
      const rate = Number(item.tax_rate || 0);
      const lineSubtotal = quantity * unitPrice;
      subtotal += lineSubtotal;

      const current = grouped.get(rate) || { taxableAmount: 0, taxAmount: 0 };
      current.taxableAmount += lineSubtotal;
      grouped.set(rate, current);

      const annotations = [
        item.unit ? `${quantity}${item.unit}` : `${quantity}`,
        `単価 ${formatJpy(unitPrice)}`,
        `税率 ${rate}%`,
        item.reduced_tax_rate ? '※軽減税率対象' : '',
        item.service_period ? `対象期間: ${item.service_period}` : '',
        item.transaction_note || '',
      ].filter(Boolean);

      return `${index + 1}. ${item.description}\n   ${annotations.join(' / ')}\n   金額(税抜): ${formatJpy(lineSubtotal)}`;
    });

    let totalTax = 0;
    const taxSummaryLines = Array.from(grouped.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rate, summary]) => {
        summary.taxAmount = applyRounding(summary.taxableAmount * (rate / 100), roundingMode);
        totalTax += summary.taxAmount;
        return `- ${rate}%対象: ${formatJpy(summary.taxableAmount)} / 税額: ${formatJpy(summary.taxAmount)}`;
      });

    const totalAmount = subtotal + totalTax;
    const issuerLines = [
      brief.issuer?.name,
      brief.issuer?.registration_number ? `登録番号: ${brief.issuer.registration_number}` : '',
      brief.issuer?.postal_code ? `郵便番号: ${brief.issuer.postal_code}` : '',
      brief.issuer?.address || '',
      brief.issuer?.contact ? `担当: ${brief.issuer.contact}` : '',
      brief.issuer?.phone ? `電話: ${brief.issuer.phone}` : '',
      // i18n-exempt: qualified-invoice (適格請求書) is a Japan-specific document format with fixed Japanese field labels
      brief.issuer?.email ? `メール: ${brief.issuer.email}` : '',
    ].filter(Boolean);

    const recipientLines = [
      brief.recipient?.name,
      brief.recipient?.department ? brief.recipient.department : '',
      brief.recipient?.contact ? `担当: ${brief.recipient.contact}` : '',
      brief.recipient?.address || '',
    ].filter(Boolean);

    const body = [
      `請求書`,
      `対象: ${brief.issue_date || ''}`,
      `発行日: ${brief.issue_date || ''}`,
      '',
      '発行者:',
      ...issuerLines,
      '',
      '宛先:',
      ...recipientLines,
      '',
      '明細:',
      ...itemLines,
      '',
      '税率別集計:',
      ...taxSummaryLines,
      '',
      `小計(税抜): ${formatJpy(subtotal)}`,
      `消費税額計: ${formatJpy(totalTax)}`,
      `合計請求額: ${formatJpy(totalAmount)}`,
    ]
      .filter(Boolean)
      .join('\n');

    const layoutArtifacts = buildInvoiceLayoutArtifacts({
      template: template as unknown as InvoiceLayoutTemplate,
      brief,
      items,
      grouped,
      subtotal,
      totalTax,
      totalAmount,
    });

    return {
      version: '1.0.0',
      generatedAt: nowIso(),
      source: {
        format: 'markdown',
        title: brief.title || 'Invoice',
        body,
      },
      metadata: {
        title: brief.title || 'Invoice',
        subject: brief.document_profile || 'qualified-invoice',
        author: 'Kyberion Media-Actuator',
        creationDate: nowIso(),
        composition: {
          kind: 'document-outline-adf',
          document_profile: brief.document_profile,
          document_type: brief.document_type,
          recommended_layout_template_id: templateId,
          recommended_theme: template?.recommended_theme || 'kyberion-standard',
          generation_boundary: buildMediaGenerationBoundary({
            document_profile: brief.document_profile,
            design_system_id: template?.design_system_id || '',
          }),
        },
      },
      renderOptions: {
        compress: true,
        unicode: true,
        xmpMetadata: true,
        tagged: false,
        linearize: false,
        objectStreams: false,
      },
      ...(layoutArtifacts
        ? {
            content: { text: body, pages: [layoutArtifacts.page] },
            aesthetic: { elements: layoutArtifacts.elements },
          }
        : {}),
    };
  }

  function compileBriefToDesignProtocol(
    rootDir: string,
    rawBrief: MediaBrief
  ): CompiledBriefDesign {
    const category = deps.resolveMediaBriefCategory(rawBrief);
    const brief = deps.normalizeBriefForCategory(rootDir, rawBrief);
    const outline = buildOutlineFromNormalizedBrief(rootDir, category, brief);
    const theme = deps.resolveNamedTheme(rootDir, outline.recommended_theme as string | undefined);

    if (category === 'presentation') {
      const compiled = buildPresentationPptxProtocol(rootDir, brief);
      return {
        ...compiled,
        protocolKind: 'pptx',
        exportKey: 'last_pptx_design',
      };
    }

    if (category === 'document') {
      const compilers: Record<string, () => CompiledDesignProtocol & { exportKey: string }> = {
        pptx: () => ({
          protocol: buildOutlineDrivenPptxProtocol(rootDir, outline).protocol,
          protocolKind: 'pptx',
          exportKey: 'last_pptx_design',
        }),
        docx: () => ({
          protocol: deps.buildReportDocxProtocol(rootDir, brief),
          protocolKind: 'docx',
          exportKey: 'last_docx_design',
        }),
        pdf: () => ({
          protocol: deps.buildReportPdfProtocol(rootDir, brief),
          protocolKind: 'pdf',
          exportKey: 'last_pdf_design',
        }),
      };
      const compile = compilers[String(brief.render_target || '').trim()];
      if (!compile) {
        throw new Error(
          `Unsupported document render_target: ${String(brief.render_target || 'unknown')}`
        );
      }
      return {
        ...compile(),
        outline,
        theme,
        themeName: recommendedThemeName(outline),
      };
    }

    if (category === 'spreadsheet') {
      return {
        protocol: deps.normalizeXlsxDesignProtocol(
          brief.payload.protocol || deps.buildTrackerSpreadsheetProtocol(rootDir, brief)
        ),
        outline,
        theme,
        themeName: recommendedThemeName(outline),
        protocolKind: 'xlsx',
        exportKey: 'last_xlsx_design',
      };
    }

    throw new Error(
      `Unsupported brief for compileBriefToDesignProtocol: ${String(rawBrief?.kind || 'unknown')}`
    );
  }

  return {
    resolveDocumentCompositionPreset,
    buildOutlineDrivenPptxProtocol,
    buildPresentationPptxProtocol,
    buildOutlineFromNormalizedBrief,
    buildCompiledBriefContext,
    renderCompiledProtocol,
    renderDiagramDocumentBrief,
    resolveObjectInput,
    resolveDocumentLayoutTemplate,
    buildDocumentPdfProtocol,
    compileBriefToDesignProtocol,
  };
}
