/**
 * The single document reader: pdf / pptx / docx / xlsx / html / markdown /
 * text / csv / tsv / json / yaml → Markdown.
 *
 * Every surface that "reads a file" goes through here — `pnpm kyberion read`,
 * `media:document_digest` and the ingest ceremony's `parse_document` — so an
 * agent never has to hand-roll unzip / pdftotext / python scripts, and a
 * document reads the same wherever it is read.
 *
 * Built on the native engines only (native PDF engine, extractPptxSlides,
 * docx-utils, xlsx-utils). OCR is opt-in and local-only: embedded images
 * (pasted tables, charts, slides pasted into Word) are recognized through the
 * governed OCR router, vector images (EMF/WMF) are rasterized via LibreOffice
 * first. Everything this module stages or extracts is removed before it
 * returns — tenant figures never outlive a read in the tmp floor.
 *
 * Prose/web/data files are read from local bytes only (html via the core
 * htmlToMarkdown converter; markdown / text / yaml as-is; json pretty-printed
 * when valid; small csv/tsv as Markdown tables). URLs are never fetched
 * here — remote content goes through the egress-governed network actuator.
 */
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { pathResolver } from '../path-resolver.js';
import {
  assertSafeRepositoryPath,
  safeExistsSync,
  safeLstat,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '../secure-io.js';
import { ocrImage } from '../ocr-bridge.js';
import type { OcrDataPolicy, OcrDataTier, OcrRoutingMode } from '../contracts/ocr-types.js';
import {
  rasterizePdfPages,
  rasterizeVectorImage,
  VECTOR_IMAGE_EXTENSIONS,
} from './visual-raster.js';
import { extractPptxSlides, type ExtractedSlide } from './native-pptx-engine/engine.js';
import { distillPdfDesign, selectPdfOcrImages } from './pdf-utils.js';
import { distillDocxDesign } from './docx-utils.js';
import {
  docxBlockParagraphs,
  docxParagraphRuns,
  type DocxDesignProtocol,
} from '../contracts/docx-protocol.js';
import { distillXlsxDesign } from './xlsx-utils.js';
import {
  DOCX_IMAGE_MARKER,
  docxToMarkdown,
  pdfToMarkdown,
  xlsxToMarkdown,
} from './protocol-to-markdown.js';
import type { PdfDesignProtocol, PdfPage } from '../contracts/pdf-protocol.js';
import { dropBrokenTextElements, pageNeedsRender, renderPdfPages } from './pdf-page-raster.js';
import { isPdfParsePasswordError, loadPdfParseRuntime } from './pdf-parse-runtime.js';
import { extractHtmlTitle, htmlToMarkdown } from './html-to-markdown.js';
import { extractOoxmlCoreTitle, OOXML_PLACEHOLDER_TITLES } from './ooxml-core-props.js';

export type OfficeDocumentFormat = 'pdf' | 'pptx' | 'docx' | 'xlsx';
export type TextDocumentFormat = 'html' | 'markdown' | 'text' | 'csv' | 'tsv' | 'json' | 'yaml';
export type ReadableDocumentFormat = OfficeDocumentFormat | TextDocumentFormat;

/** Binary office/pdf documents only — for callers that must not accept prose files. */
export const OFFICE_DOCUMENT_EXTENSIONS: Readonly<Record<string, OfficeDocumentFormat>> = {
  '.pdf': 'pdf',
  '.pptx': 'pptx',
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsx',
};

export const READABLE_DOCUMENT_EXTENSIONS: Readonly<Record<string, ReadableDocumentFormat>> = {
  ...OFFICE_DOCUMENT_EXTENSIONS,
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.txt': 'text',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
};

/** Small delimited files become Markdown tables; larger ones stay as raw text. */
export const DELIMITED_TABLE_MAX_ROWS = 200;
export const DELIMITED_TABLE_MAX_COLS = 40;

export interface ReadDocumentOptions {
  /** OCR embedded images (slides, pages, pictures). */
  ocr?: boolean;
  ocrLanguage?: string;
  ocrMode?: OcrRoutingMode;
  /** Tier of the source. PII may be retained when the caller declares this. */
  tier?: OcrDataTier;
  /** Owning tenant for tier-aware external egress checks. */
  tenantSlug?: string;
  /** Provider data-use ceiling. Defaults to local_only. */
  trainingUse?: OcrDataPolicy;
  /**
   * Also write every embedded image (slide / page / picture) into this
   * directory inside the repository — EMF/WMF converted to PNG — so a reader
   * can look at figures without extracting the package by hand.
   */
  imagesDir?: string;
}

export interface ReadDocumentImage {
  /** Where the image sits: "slide 8", "page 3", "picture 2". */
  location: string;
  /** Package part or source name, e.g. "ppt/media/image45.emf". */
  source: string;
  /** Written file (repository-absolute). */
  path: string;
}

export interface ReadDocumentTable {
  name: string;
  markdown: string;
}

export interface ReadDocumentResult {
  format: ReadableDocumentFormat;
  markdown: string;
  /** Classification carried with the extracted content for the next storage step. */
  dataTier?: OcrDataTier;
  trainingUse?: OcrDataPolicy;
  title?: string;
  tables: ReadDocumentTable[];
  /** Things the reader could not see (unreadable images, hidden sheets …). */
  warnings: string[];
  /** Images written to `imagesDir` (empty unless requested). */
  images: ReadDocumentImage[];
}

const OCR_NOTE = 'OCR — unverified, check figures against the source';

/**
 * Placeholder titles writers / parsers invent when a package has none.
 * Never surface these as a document title in `kyberion read`.
 */
const DOCUMENT_PLACEHOLDER_TITLES = new Set([
  ...OOXML_PLACEHOLDER_TITLES,
  'PDF Specification',
  'Kyberion PDF',
]);

/** First non-empty, non-placeholder candidate wins. */
function pickDocumentTitle(...candidates: Array<string | undefined | null>): string | undefined {
  for (const candidate of candidates) {
    const title = String(candidate ?? '').trim();
    if (title && !DOCUMENT_PLACEHOLDER_TITLES.has(title)) return title;
  }
  return undefined;
}

/**
 * Ensure Markdown leads with `# title` when we have a package/document title
 * that is not already visible as the first H1 or `## Slide N: …` heading.
 */
function withLeadingTitle(
  markdown: string,
  title: string | undefined
): { markdown: string; title?: string } {
  if (!title) return { markdown };
  const h1 = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  if (h1 === title) return { markdown, title };
  const slideHeading = /^##\s+Slide\s+\d+:\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  if (slideHeading === title) return { markdown, title };
  return { markdown: `# ${title}\n\n${markdown}`.trim(), title };
}

/** OLE compound-file magic: what Office writes for password-protected files. */
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** Format from the file extension, or undefined when the reader cannot handle it. */
export function inferDocumentFormat(filePath: string): ReadableDocumentFormat | undefined {
  return READABLE_DOCUMENT_EXTENSIONS[path.extname(filePath).toLowerCase()];
}

/** Password-protected (or legacy binary) Office files cannot be read — fail with an actionable message. */
export function assertReadableOfficeBytes(raw: Buffer, format: string): void {
  if (!['docx', 'xlsx', 'pptx'].includes(format)) return;
  if (raw.subarray(0, 8).equals(CFB_MAGIC)) {
    throw new Error(
      `[document-reader] the ${format} is password-protected (or a legacy binary Office file). ` +
        'Ask the owner for a decrypted copy (Office: File → Info → Protect → remove the password) and read that.'
    );
  }
}

function loadBytes(source: string | Buffer): Buffer {
  if (Buffer.isBuffer(source)) return source;
  const absolute = assertSafeRepositoryPath(pathResolver.rootResolve(source));
  if (!safeExistsSync(absolute)) throw new Error(`[document-reader] file not found: ${absolute}`);
  if (!safeLstat(absolute).isFile()) {
    throw new Error(`[document-reader] not a regular file: ${absolute}`);
  }
  return safeReadFile(absolute, { encoding: null }) as Buffer;
}

/** Read a pdf / pptx / docx / xlsx / html / markdown / text / csv / tsv / json / yaml into Markdown. */
export async function readDocument(
  source: string | Buffer,
  format: ReadableDocumentFormat,
  options: ReadDocumentOptions = {}
): Promise<ReadDocumentResult> {
  const raw = loadBytes(source);
  assertReadableOfficeBytes(raw, format);
  const exporter = options.imagesDir ? new ImageExporter(options.imagesDir) : undefined;
  let result: Omit<ReadDocumentResult, 'images'>;
  switch (format) {
    case 'pptx':
      result = await readPptx(raw, options, exporter);
      break;
    case 'pdf':
      result = await readPdf(raw, options, exporter);
      break;
    case 'docx':
      result = await readDocx(raw, options, exporter);
      break;
    case 'xlsx':
      result = await readXlsx(raw);
      break;
    case 'html':
    case 'markdown':
    case 'text':
    case 'csv':
    case 'tsv':
    case 'json':
    case 'yaml':
      result = readTextDocument(raw, format);
      break;
    default:
      throw new Error(`[document-reader] unsupported format: ${String(format)}`);
  }
  return {
    ...result,
    ...(options.tier ? { dataTier: options.tier } : {}),
    ...(options.trainingUse ? { trainingUse: options.trainingUse } : {}),
    images: exporter?.images ?? [],
  };
}

/** Writes images into the requested directory, converting vector formats. */
class ImageExporter {
  readonly images: ReadDocumentImage[] = [];
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = assertSafeRepositoryPath(pathResolver.rootResolve(dir), { allowMissingLeaf: true });
    safeMkdir(this.dir, { recursive: true });
  }

  write(location: string, source: string, data: Buffer): void {
    const safeLocation = location.replace(/\s+/g, '-');
    const base = path.basename(source).replace(/[^\w.\-]+/g, '_');
    let target = path.join(this.dir, `${safeLocation}-${base}`);
    safeWriteFile(target, data);
    if (VECTOR_IMAGE_EXTENSIONS.has(path.extname(base).toLowerCase())) {
      const raster = rasterizeVectorImage({ sourcePath: target, outDir: this.dir });
      // LibreOffice's throwaway user profile must not land in the reader's folder.
      safeRmSync(path.join(this.dir, 'lo-profile'), { recursive: true, force: true });
      if (raster.available && raster.png_path) {
        safeRmSync(target, { force: true });
        target = raster.png_path;
      }
    }
    this.images.push({ location, source, path: target });
  }
}

// ─── OCR plumbing ──────────────────────────────────────────

interface OcrOutcome {
  text?: string;
  unreadable?: string;
}

/** OCR one staged image file; vector images are rasterized first. */
async function ocrStagedImage(
  imagePath: string,
  workDir: string,
  label: string,
  options: ReadDocumentOptions
): Promise<OcrOutcome> {
  let target = imagePath;
  if (VECTOR_IMAGE_EXTENSIONS.has(path.extname(imagePath).toLowerCase())) {
    const raster = rasterizeVectorImage({ sourcePath: imagePath, outDir: workDir });
    if (!raster.available || !raster.png_path) {
      return { unreadable: `${label} (${raster.unavailable_reason || 'not rasterizable'})` };
    }
    target = raster.png_path;
  }
  try {
    const result = await ocrImage({
      path: target,
      language: options.ocrLanguage || 'jpn+eng',
      mode:
        options.ocrMode ||
        (options.trainingUse && options.trainingUse !== 'local_only' ? 'balanced' : 'local_only'),
      ...(options.tier ? { tier: options.tier } : {}),
      ...(options.tenantSlug ? { tenant_slug: options.tenantSlug } : {}),
      training_use: options.trainingUse || 'local_only',
    });
    return result.text.trim() ? { text: result.text.trim() } : {};
  } catch (error) {
    return { unreadable: `${label} (${(error as Error).message})` };
  }
}

async function withWorkDir<T>(label: string, run: (workDir: string) => Promise<T>): Promise<T> {
  const workDir = pathResolver.sharedTmp(`document-reader/${label}-${randomUUID()}`);
  safeMkdir(workDir, { recursive: true });
  try {
    return await run(workDir);
  } finally {
    safeRmSync(workDir, { recursive: true, force: true });
  }
}

function ocrBlock(heading: string, texts: string[]): string {
  return [heading, ['```text', ...texts, '```'].join('\n')].join('\n\n');
}

function markdownTable(rows: string[][]): string {
  const width = Math.max(...rows.map((row) => row.length));
  const cell = (value: string | undefined) =>
    String(value ?? '')
      .replace(/\n/g, ' / ')
      .replace(/\\/g, '\\\\')
      .replace(/\|/g, '\\|');
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cell(row[i])).join(' | ')} |`;
  return [
    line(rows[0]),
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...rows.slice(1).map(line),
  ].join('\n');
}

// ─── PPTX ──────────────────────────────────────────────────

async function ocrPptxSlideImages(
  raw: Buffer,
  slides: ExtractedSlide[],
  options: ReadDocumentOptions
): Promise<Map<string, { text: string[]; unreadable: string[] }>> {
  const zip = new AdmZip(raw);
  const byEntry = new Map<string, { text: string[]; unreadable: string[] }>();
  await withWorkDir('pptx-ocr', async (workDir) => {
    const cache = new Map<string, OcrOutcome>();
    for (const slide of slides) {
      const found = { text: [] as string[], unreadable: [] as string[] };
      for (const part of slide.image_parts) {
        if (!cache.has(part)) {
          const label = path.posix.basename(part);
          const data = zip.getEntry(part)?.getData();
          if (!data) {
            cache.set(part, { unreadable: `${label} (missing from package)` });
          } else {
            const imagePath = path.join(workDir, `${cache.size}-${label}`);
            safeWriteFile(imagePath, data);
            cache.set(part, await ocrStagedImage(imagePath, workDir, label, options));
          }
        }
        const outcome = cache.get(part)!;
        if (outcome.text) found.text.push(outcome.text);
        if (outcome.unreadable) found.unreadable.push(outcome.unreadable);
      }
      byEntry.set(slide.entry_name, found);
    }
  });
  return byEntry;
}

async function readPptx(
  raw: Buffer,
  options: ReadDocumentOptions,
  exporter?: ImageExporter
): Promise<Omit<ReadDocumentResult, 'images'>> {
  const slides = extractPptxSlides(raw);
  if (exporter) {
    const zip = new AdmZip(raw);
    for (const slide of slides) {
      for (const part of slide.image_parts) {
        const data = zip.getEntry(part)?.getData();
        if (data) exporter.write(`slide ${slide.position}`, part, data);
      }
    }
  }
  const imageText = options.ocr ? await ocrPptxSlideImages(raw, slides, options) : undefined;
  const tables: ReadDocumentTable[] = [];
  const warnings: string[] = [];
  const chunks: string[] = [];
  for (const slide of slides) {
    const heading = slide.shapes_text[0]?.split('\n')[0]?.trim();
    const lines = [
      `## Slide ${slide.position}${heading ? `: ${heading}` : ''}${slide.hidden ? ' (hidden)' : ''}`,
    ];
    if (slide.shapes_text.length > 0) lines.push(slide.shapes_text.join('\n\n'));
    slide.tables.forEach((rows, index) => {
      const markdown = markdownTable(rows);
      tables.push({ name: `slide ${slide.position} table ${index + 1}`, markdown });
      lines.push(markdown);
    });
    const images = imageText?.get(slide.entry_name);
    if (images && images.text.length > 0) {
      lines.push(ocrBlock(`### Image text (${OCR_NOTE})`, images.text));
    }
    if (images && images.unreadable.length > 0) {
      lines.push(`_Unreadable images: ${images.unreadable.join('; ')}_`);
      warnings.push(`slide ${slide.position}: unreadable images ${images.unreadable.join('; ')}`);
    }
    if (!imageText && slide.image_parts.length > 0) {
      lines.push(`_${slide.image_parts.length} image(s) not OCR'd_`);
    }
    if (slide.notes_text) {
      lines.push('### Speaker notes', slide.notes_text.replace(/^/gm, '> '));
    }
    chunks.push(lines.join('\n\n'));
  }
  if (!options.ocr && slides.some((slide) => slide.image_parts.length > 0)) {
    warnings.push('slide images were not OCR’d — pass ocr to read text inside them');
  }
  const contentTitle = slides[0]?.shapes_text[0]?.split('\n')[0]?.trim() || undefined;
  // File → Properties title wins over the first shape (same as PDF Info / XMP).
  const title = pickDocumentTitle(extractOoxmlCoreTitle(raw), contentTitle);
  const body = chunks.join('\n\n');
  const headed = withLeadingTitle(body, title);
  return {
    format: 'pptx',
    markdown: headed.markdown,
    tables,
    warnings,
    ...(headed.title ? { title: headed.title } : {}),
  };
}

// ─── PDF ───────────────────────────────────────────────────

interface PdfParseDocumentData {
  pages: string[];
  title?: string;
  encrypted: boolean;
  pageDimensions: Map<number, { width: number; height: number }>;
}

const PDF_PASSWORD_ERROR_MESSAGE =
  '[document-reader] the pdf is password-protected. ' +
  'Ask the owner for a decrypted copy (remove the open/user password) and read that.';

async function extractPdfParseDocument(
  raw: Buffer,
  shouldFetchInfo: (pageCount: number) => boolean
): Promise<PdfParseDocumentData | null> {
  let runtime: Awaited<ReturnType<typeof loadPdfParseRuntime>>;
  try {
    runtime = await loadPdfParseRuntime();
  } catch {
    return null;
  }
  const parser = new runtime.PDFParse({ data: new Uint8Array(raw) });
  try {
    const result = await parser.getText();
    if (!Array.isArray(result.pages)) return null;
    const pages = result.pages.map((page: { text?: string }) => String(page.text ?? '').trim());
    let title: string | undefined;
    let encrypted = false;
    const pageDimensions = new Map<number, { width: number; height: number }>();
    if (shouldFetchInfo(pages.length)) {
      try {
        const infoResult = await parser.getInfo({ parsePageInfo: true });
        if (typeof infoResult.info?.Title === 'string' && infoResult.info.Title.trim()) {
          title = infoResult.info.Title.trim();
        }
        encrypted = Boolean(infoResult.info?.EncryptFilterName);
        for (const pageInfo of infoResult.pages ?? []) {
          if (
            typeof pageInfo.pageNumber === 'number' &&
            typeof pageInfo.width === 'number' &&
            pageInfo.width > 0 &&
            typeof pageInfo.height === 'number' &&
            pageInfo.height > 0
          ) {
            pageDimensions.set(pageInfo.pageNumber, {
              width: pageInfo.width,
              height: pageInfo.height,
            });
          }
        }
      } catch {
        // Metadata and dimension lookup is best-effort once text extraction succeeded.
      }
    }
    return { pages, title, encrypted, pageDimensions };
  } catch (error) {
    if (isPdfParsePasswordError(error, runtime.PasswordException)) {
      throw new Error(PDF_PASSWORD_ERROR_MESSAGE);
    }
    return null; // pdf-parse unavailable or failed — the native text stands.
  } finally {
    await parser.destroy();
  }
}

/**
 * Ratio of decoded text that is raw-byte garbage: C0/C1 control characters
 * plus the Latin-1 supplement band. Subset CID fonts without a /ToUnicode
 * map (common in Quartz/LibreOffice-produced CJK PDFs) decode as raw bytes,
 * leaving control characters and Latin-1 soup where the real script should
 * be. Real prose never carries control characters — the NICT A2B notice
 * produced ~59% garbage this way.
 */
export function unmappableTextRatio(text: string): { control: number; combined: number } {
  let nonSpace = 0;
  let control = 0;
  let latin1 = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    nonSpace += 1;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) control += 1;
    else if (cp >= 0xa0 && cp <= 0xff) latin1 += 1;
  }
  if (nonSpace === 0) return { control: 0, combined: 0 };
  return { control: control / nonSpace, combined: (control + latin1) / nonSpace };
}

/** Control bytes alone are decisive at 2%; controls+Latin-1 at 30% (legit accented prose stays far below). */
export function isUnmappableTextLayer(text: string): boolean {
  const ratio = unmappableTextRatio(text);
  return ratio.control > 0.02 || ratio.combined > 0.3;
}

/**
 * Recover pages whose text layer cannot be mapped to Unicode: rasterize the
 * PDF with pdftoppm and OCR the rendered pages. Replaces `page.text` and
 * drops the garbled positioned elements so table reconstruction and prose
 * extraction read the OCR output instead of raw-byte mojibake.
 */
async function ocrUnmappablePdfPages(
  pdfPath: string,
  pages: PdfPage[],
  workDir: string,
  options: ReadDocumentOptions
): Promise<{ recovered: number; failed: number; unavailable_reason?: string }> {
  const rasterDir = path.join(workDir, 'page-raster');
  const raster = rasterizePdfPages({ pdfPath, outDir: rasterDir, dpi: 200 });
  if (!raster.available) {
    return { recovered: 0, failed: 0, unavailable_reason: raster.unavailable_reason };
  }
  const imageByPage = new Map<number, string>();
  for (const imagePath of raster.images) {
    const pageNumber = Number(imagePath.match(/page-(\d+)\.png$/u)?.[1] || 0);
    if (pageNumber > 0) imageByPage.set(pageNumber, imagePath);
  }
  let recovered = 0;
  let failed = 0;
  for (const page of pages) {
    const imagePath = imageByPage.get(page.pageNumber);
    if (!imagePath) {
      failed += 1;
      continue;
    }
    try {
      const result = await ocrImage({
        path: imagePath,
        language: options.ocrLanguage || 'jpn+eng',
        mode:
          options.ocrMode ||
          (options.trainingUse && options.trainingUse !== 'local_only' ? 'balanced' : 'local_only'),
        ...(options.tier ? { tier: options.tier } : {}),
        ...(options.tenantSlug ? { tenant_slug: options.tenantSlug } : {}),
        training_use: options.trainingUse || 'local_only',
      });
      if (!result.text.trim()) {
        failed += 1;
        continue;
      }
      page.text = result.text.trim();
      page.elements = [];
      recovered += 1;
    } catch {
      failed += 1;
    }
  }
  return { recovered, failed };
}

/**
 * OCR each page's placed images (≥3% of the page) into `page.imageOcr`.
 * Shared with media:pdf_extract so both surfaces OCR PDFs the same way.
 */
export async function ocrPdfDesignImages(
  design: PdfDesignProtocol,
  options: ReadDocumentOptions & { minAreaRatio?: number } = {}
): Promise<void> {
  for (const page of design.content?.pages ?? []) {
    const imageOcr: NonNullable<typeof page.imageOcr> = [];
    const skipped: NonNullable<typeof page.imageOcrSkipped> = [];
    for (const image of selectPdfOcrImages(page, { minAreaRatio: options.minAreaRatio })) {
      try {
        const result = await ocrImage({
          path: image.path,
          language: options.ocrLanguage || 'jpn+eng',
          mode:
            options.ocrMode ||
            (options.trainingUse && options.trainingUse !== 'local_only'
              ? 'balanced'
              : 'local_only'),
          ...(options.tier ? { tier: options.tier } : {}),
          ...(options.tenantSlug ? { tenant_slug: options.tenantSlug } : {}),
          training_use: options.trainingUse || 'local_only',
        });
        if (result.text.trim()) {
          imageOcr.push({
            imagePath: image.path,
            text: result.text.trim(),
            confidence: result.confidence,
            provider: result.provider,
          });
        }
      } catch (error) {
        skipped.push({ imagePath: image.path, reason: (error as Error).message });
      }
    }
    if (imageOcr.length) page.imageOcr = imageOcr;
    if (skipped.length) page.imageOcrSkipped = skipped;
  }
}

/**
 * Pages whose text layer is unusable (broken font mapping) or that are pure
 * vector drawings have nothing for the text extractor or the embedded-image OCR
 * to read. Draw them with pdf.js (no external binary), drop the garbage text,
 * and — when asked — export the page image (`--images`) and OCR it (`--ocr`).
 * Returns the warnings the reader must surface.
 */
async function renderUnreadablePdfPages(
  raw: Buffer,
  pages: PdfPage[],
  workDir: string,
  options: ReadDocumentOptions,
  exporter?: ImageExporter,
  extraUnreadablePages?: ReadonlySet<number>
): Promise<string[]> {
  // Garbage glyphs must not reach the Markdown, nor feed the table detector.
  for (const page of pages) dropBrokenTextElements(page);
  const flagged = pages.filter(
    (page) =>
      extraUnreadablePages?.has(page.pageNumber) ||
      pageNeedsRender(page, selectPdfOcrImages(page).length > 0)
  );
  if (flagged.length === 0) return [];
  const labels = flagged.map((page) => page.pageNumber).join(', ');
  for (const page of flagged) page.text = '';
  if (!options.ocr && !exporter) {
    return [
      `page ${labels}: text layer is unreadable (broken font mapping or vector drawing) — ` +
        'pass --ocr to OCR a rendered copy and --images <dir> to save the page image for `kyberion see`',
    ];
  }
  let rendered: Awaited<ReturnType<typeof renderPdfPages>>;
  try {
    rendered = await renderPdfPages(
      raw,
      flagged.map((page) => page.pageNumber)
    );
  } catch (error) {
    return [
      `page ${labels}: unreadable text layer and page rendering failed (${(error as Error).message})`,
    ];
  }
  const warnings: string[] = [];
  for (const { pageNumber, png } of rendered) {
    const page = flagged.find((candidate) => candidate.pageNumber === pageNumber);
    if (!page) continue;
    const name = `page-${pageNumber}-render.png`;
    exporter?.write(`page ${pageNumber}`, name, png);
    if (!options.ocr) continue;
    const staged = path.join(workDir, name);
    safeWriteFile(staged, png);
    const outcome = await ocrStagedImage(staged, workDir, `page ${pageNumber}`, options);
    if (outcome.text) {
      page.imageOcr = [...(page.imageOcr ?? []), { imagePath: staged, text: outcome.text }];
    } else if (outcome.unreadable) {
      page.imageOcrSkipped = [
        ...(page.imageOcrSkipped ?? []),
        { imagePath: staged, reason: outcome.unreadable },
      ];
    }
  }
  warnings.push(
    options.ocr
      ? `page ${labels}: text layer was unreadable, read from a rendered image instead. ` +
          'OCR loses diagram structure — save the images with --images <dir> and look at them with `kyberion see`'
      : `page ${labels}: text layer is unreadable — rendered page image saved with --images; look at it with \`kyberion see\` (add --ocr for text)`
  );
  return warnings;
}

const DEFAULT_PDF_PAGE_WIDTH = 595;
const DEFAULT_PDF_PAGE_HEIGHT = 842;

async function readPdf(
  raw: Buffer,
  options: ReadDocumentOptions,
  exporter?: ImageExporter
): Promise<Omit<ReadDocumentResult, 'images'>> {
  return withWorkDir('pdf', async (workDir) => {
    const pdfPath = path.join(workDir, 'source.pdf');
    safeWriteFile(pdfPath, raw);
    const design = await distillPdfDesign(pdfPath);
    const imageDirs = new Set<string>();
    for (const page of design.content?.pages ?? []) {
      for (const image of page.images ?? [])
        if (image.path) imageDirs.add(path.dirname(image.path));
    }
    try {
      const nativePages = design.content?.pages ?? [];
      const hasEncryptMarker = raw.includes('/Encrypt');
      // pdf-parse reconstructs reading order better than the positioned-glyph
      // text, and also decrypts owner/permissions-locked PDFs that the native
      // parser skips; keep native layout/images when unencrypted and swap in its text.
      const parsed = await extractPdfParseDocument(
        raw,
        (parsedPageCount) =>
          hasEncryptMarker ||
          nativePages.length === 0 ||
          parsedPageCount !== nativePages.length ||
          !pickDocumentTitle(design.metadata?.title)
      );

      let pages: PdfPage[] = nativePages;
      let effectiveDesign: PdfDesignProtocol = design;
      let fallbackEncrypted = false;
      let fullFallbackCount = 0;
      const synthesizedMissingPageNumbers: number[] = [];
      const fallbackEmptyPageNumbers = new Set<number>();

      const buildFallbackPage = (pageNumber: number, text: string): PdfPage => {
        const dims = parsed?.pageDimensions.get(pageNumber);
        return {
          pageNumber,
          width: dims?.width ?? DEFAULT_PDF_PAGE_WIDTH,
          height: dims?.height ?? DEFAULT_PDF_PAGE_HEIGHT,
          text,
        };
      };

      if (parsed && parsed.pages.length > 0) {
        if (parsed.encrypted || nativePages.length === 0) {
          fallbackEncrypted = parsed.encrypted;
          pages = parsed.pages.map((text, index) => {
            const pageNumber = index + 1;
            if (!text.trim()) fallbackEmptyPageNumbers.add(pageNumber);
            return buildFallbackPage(pageNumber, text);
          });
          fullFallbackCount = pages.length;
          // On encrypted PDFs, native outlines/acroForm contain un-decrypted bytes.
          effectiveDesign = {
            ...design,
            content: {
              text: pages.map((page) => page.text).join('\n\n'),
              pages,
            },
            ...(parsed.encrypted ? { outlines: undefined, acroForm: undefined } : {}),
          };
        } else if (parsed.pages.length === nativePages.length) {
          nativePages.forEach((page, index) => {
            if (parsed.pages[index]) page.text = parsed.pages[index];
          });
        } else {
          const nativeByPage = new Map<number, PdfPage>();
          for (const nativePage of nativePages) {
            nativeByPage.set(nativePage.pageNumber, nativePage);
          }
          const merged: PdfPage[] = [];
          parsed.pages.forEach((text, index) => {
            const pageNumber = index + 1;
            const nativePage = nativeByPage.get(pageNumber);
            if (nativePage) {
              if (text) nativePage.text = text;
              merged.push(nativePage);
              return;
            }
            if (text.trim()) {
              merged.push(buildFallbackPage(pageNumber, text));
              synthesizedMissingPageNumbers.push(pageNumber);
            }
          });
          for (const nativePage of nativePages) {
            if (nativePage.pageNumber > parsed.pages.length) {
              merged.push(nativePage);
            }
          }
          merged.sort((a, b) => a.pageNumber - b.pageNumber);
          pages = merged;
          effectiveDesign = {
            ...design,
            content: {
              text: pages.map((page) => page.text).join('\n\n'),
              pages,
            },
          };
        }
      }

      // Judge what the renderer would emit: page.text plus positioned
      // element text — a clean pdf-parse text can replace page.text while the
      // elements still carry raw-byte mojibake into table reconstruction.
      const unmappablePages = pages.filter((page) =>
        isUnmappableTextLayer(
          `${page.text}\n${(page.elements ?? []).map((element) => element.text ?? '').join(' ')}`
        )
      );
      let ocrRecovered = 0;
      let ocrFailed = 0;
      let rasterUnavailable: string | undefined;
      if (options.ocr && unmappablePages.length > 0) {
        const recovery = await ocrUnmappablePdfPages(pdfPath, unmappablePages, workDir, options);
        ocrRecovered = recovery.recovered;
        ocrFailed = recovery.failed;
        rasterUnavailable = recovery.unavailable_reason;
      }
      if (options.ocr) await ocrPdfDesignImages(effectiveDesign, options);
      const renderWarnings = await renderUnreadablePdfPages(
        raw,
        pages,
        workDir,
        options,
        exporter,
        fallbackEmptyPageNumbers
      );
      if (exporter) {
        for (const page of pages) {
          for (const image of page.images ?? []) {
            if (image.path && safeExistsSync(image.path)) {
              exporter.write(
                `page ${page.pageNumber}`,
                path.basename(image.path),
                safeReadFile(image.path, { encoding: null }) as Buffer
              );
            }
          }
        }
      }
      // Author / creator are personal names more often than not — the reader
      // does not surface them. Subject stays in distill metadata only.
      // Never use un-decrypted native metadata when the PDF is encrypted.
      const title = fallbackEncrypted
        ? pickDocumentTitle(parsed?.title)
        : pickDocumentTitle(design.metadata?.title, parsed?.title);
      const body = pdfToMarkdown({ ...effectiveDesign, metadata: undefined } as PdfDesignProtocol);
      const headed = withLeadingTitle(body, title);
      const warnings: string[] = [...renderWarnings];
      if (fullFallbackCount > 0) {
        warnings.push(
          fallbackEncrypted
            ? `PDF is encrypted (owner/permissions lock) — extracted text from ${fullFallbackCount} page(s) via pdf.js fallback; embedded images and native table layout were not extracted`
            : `native PDF parser extracted 0 page(s) — extracted text from ${fullFallbackCount} page(s) via pdf.js fallback; embedded images and native table layout were not extracted`
        );
      } else if (synthesizedMissingPageNumbers.length > 0) {
        warnings.push(
          `page ${synthesizedMissingPageNumbers.join(', ')}: native PDF parser missed these page(s) — extracted text via pdf.js fallback; embedded images and native table layout were not extracted`
        );
      }
      const skipped = pages.reduce((sum, page) => sum + (page.imageOcrSkipped?.length ?? 0), 0);
      if (skipped) warnings.push(`${skipped} page image(s) could not be OCR’d`);
      if (ocrRecovered > 0) {
        warnings.push(
          `${ocrRecovered} page(s) had an unmappable text layer (embedded fonts lack a Unicode cmap) — recovered via page OCR (unverified)`
        );
      }
      if (rasterUnavailable) {
        warnings.push(`unmappable text layer could not be OCR’d: ${rasterUnavailable}`);
      } else if (ocrFailed > 0) {
        warnings.push(`${ocrFailed} page(s) with an unmappable text layer could not be OCR’d`);
      }
      if (!options.ocr && unmappablePages.length > 0) {
        warnings.push(
          `${unmappablePages.length} page(s) have an unmappable text layer (embedded fonts lack a Unicode cmap) — pass ocr to recover them via page OCR`
        );
      }
      if (!options.ocr && pages.some((page) => selectPdfOcrImages(page).length > 0)) {
        warnings.push('page images were not OCR’d — pass ocr to read text inside them');
      }
      if (!headed.markdown.trim() && warnings.length === 0) {
        warnings.push('PDF yielded no readable text or pages');
      }
      return {
        format: 'pdf' as const,
        markdown: headed.markdown,
        tables: [],
        warnings,
        ...(headed.title ? { title: headed.title } : {}),
      };
    } finally {
      for (const dir of imageDirs) safeRmSync(dir, { recursive: true, force: true });
    }
  });
}

// ─── DOCX ──────────────────────────────────────────────────

/**
 * Pictures of a distilled DOCX keyed by package target (the markdown marker key):
 * drawings with inline data, then pictures carried as passthrough parts (VML image
 * data, textbox pictures, OLE previews referenced from verbatim markup).
 */
function docxDrawingImages(
  design: DocxDesignProtocol,
  visibleTargets: ReadonlySet<string>
): Map<string, { data: string; extension: string }> {
  const targets = new Map(design.relationships.map((rel) => [rel.id, rel.target]));
  const images = new Map<string, { data: string; extension: string }>();
  const add = (target: string, data: string) => {
    if (visibleTargets.has(target) && !images.has(target)) {
      images.set(target, { data, extension: path.extname(target).toLowerCase() || '.png' });
    }
  };
  for (const paragraph of docxBlockParagraphs(design.body)) {
    for (const run of docxParagraphRuns(paragraph.content)) {
      for (const c of run.content) {
        if (c.type !== 'drawing' || !c.drawing.imageData) continue;
        const target =
          (c.drawing.imageRId && targets.get(c.drawing.imageRId)) || c.drawing.name || 'embedded';
        add(target, c.drawing.imageData);
      }
    }
  }
  const parts = new Map((design.passthroughParts ?? []).map((part) => [part.path, part]));
  for (const rel of design.relationships) {
    if (rel.type !== 'image' || rel.targetMode === 'External') continue;
    const part = parts.get(`word/${rel.target}`);
    if (part?.encoding === 'base64') add(rel.target, part.content);
  }
  return images;
}

async function readDocx(
  raw: Buffer,
  options: ReadDocumentOptions,
  exporter?: ImageExporter
): Promise<Omit<ReadDocumentResult, 'images'>> {
  // Pictures stay in memory: the markdown only carries markers.
  const includePictures = !!(options.ocr || exporter);
  const design = await distillDocxDesign(raw, {
    embedImages: includePictures,
    packagePayloads: includePictures ? 'images' : 'text',
  });
  let markdown = docxToMarkdown(design);
  const visibleTargets = new Set(
    Array.from(markdown.matchAll(DOCX_IMAGE_MARKER), (match) => match[1])
  );
  const images = docxDrawingImages(design, visibleTargets);
  const warnings: string[] = [];
  if (exporter) {
    let index = 0;
    for (const [target, image] of images) {
      index += 1;
      exporter.write(`picture ${index}`, target, Buffer.from(image.data, 'base64'));
    }
  }
  if (options.ocr && images.size > 0) {
    const ocrText = new Map<string, string>();
    await withWorkDir('docx-ocr', async (workDir) => {
      let counter = 0;
      for (const [target, image] of images) {
        counter += 1;
        const imagePath = path.join(workDir, `image-${counter}${image.extension}`);
        safeWriteFile(imagePath, Buffer.from(image.data, 'base64'));
        const outcome = await ocrStagedImage(imagePath, workDir, target, options);
        if (outcome.text) ocrText.set(target, outcome.text);
        if (outcome.unreadable) warnings.push(`unreadable image ${outcome.unreadable}`);
      }
    });
    markdown = markdown.replace(DOCX_IMAGE_MARKER, (marker, target: string) => {
      const text = ocrText.get(target);
      return text ? ocrBlock(`_[image: ${target}] text (${OCR_NOTE}):_`, [text]) : marker;
    });
  } else if (!options.ocr && visibleTargets.size > 0) {
    warnings.push(
      `${visibleTargets.size} picture(s) not OCR’d — pass --ocr to read text inside them`
    );
  }
  const headingTitle = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim();
  // File → Properties title wins over the first Heading 1.
  const title = pickDocumentTitle(extractOoxmlCoreTitle(raw), headingTitle);
  const headed = withLeadingTitle(markdown, title);
  return {
    format: 'docx',
    markdown: headed.markdown,
    tables: [],
    warnings,
    ...(headed.title ? { title: headed.title } : {}),
  };
}

// ─── XLSX ──────────────────────────────────────────────────

async function readXlsx(raw: Buffer): Promise<Omit<ReadDocumentResult, 'images'>> {
  const design = await distillXlsxDesign(raw);
  const tables: ReadDocumentTable[] = [];
  const chunks: string[] = [];
  const hidden: string[] = [];
  for (const sheet of design.sheets) {
    if (sheet.state === 'hidden' || sheet.state === 'veryHidden') {
      hidden.push(sheet.name);
      continue;
    }
    const markdown = xlsxToMarkdown({ ...design, sheets: [sheet] }).trim();
    if (!markdown || markdown === '(Empty sheet)') continue;
    tables.push({ name: sheet.name, markdown });
    chunks.push(`## ${sheet.name}\n\n${markdown}`);
  }
  const warnings: string[] = [];
  if (hidden.length) {
    chunks.push(`_Hidden sheets not read: ${hidden.join(', ')}_`);
    warnings.push(`hidden sheets not read: ${hidden.join(', ')}`);
  }
  const title = pickDocumentTitle(extractOoxmlCoreTitle(raw));
  const headed = withLeadingTitle(chunks.join('\n\n'), title);
  return {
    format: 'xlsx',
    markdown: headed.markdown,
    tables,
    warnings,
    ...(headed.title ? { title: headed.title } : {}),
  };
}

// ─── HTML / Markdown / text / csv / tsv / json / yaml ───────

function splitDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  if (delimiter === '\t') {
    return line.split('\t').map((cell) => cell.trim());
  }
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (inQuotes) {
      if (ch === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function readDelimitedDocument(
  source: string,
  format: 'csv' | 'tsv'
): Omit<ReadDocumentResult, 'images'> {
  const warnings: string[] = [];
  const delimiter = format === 'tsv' ? '\t' : ',';
  const nonEmpty = source
    .split('\n')
    .map((line) => line.replace(/\s+$/u, ''))
    .filter((line) => line.length > 0);

  if (nonEmpty.length === 0) {
    warnings.push('document body is empty');
    return { format, markdown: source, tables: [], warnings };
  }

  const rows = nonEmpty.map((line) => splitDelimitedLine(line, delimiter));
  const width = Math.max(...rows.map((row) => row.length));
  const tooWide = width > DELIMITED_TABLE_MAX_COLS;
  const tooTall = rows.length > DELIMITED_TABLE_MAX_ROWS;
  if (tooWide || tooTall) {
    const reasons: string[] = [];
    if (tooTall) reasons.push(`${rows.length} rows > ${DELIMITED_TABLE_MAX_ROWS}`);
    if (tooWide) reasons.push(`${width} columns > ${DELIMITED_TABLE_MAX_COLS}`);
    warnings.push(`${format} left as-is (${reasons.join(', ')}) — use data-actuator for queries`);
    return { format, markdown: source, tables: [], warnings };
  }

  const padded = rows.map((row) => Array.from({ length: width }, (_, i) => row[i] ?? ''));
  const markdown = markdownTable(padded);
  return {
    format,
    markdown,
    tables: [{ name: format, markdown }],
    warnings,
  };
}

function readJsonDocument(source: string): Omit<ReadDocumentResult, 'images'> {
  const warnings: string[] = [];
  if (!source.trim()) {
    warnings.push('document body is empty');
    return { format: 'json', markdown: source, tables: [], warnings };
  }
  try {
    const parsed: unknown = JSON.parse(source);
    const markdown = `${JSON.stringify(parsed, null, 2)}\n`;
    return { format: 'json', markdown, tables: [], warnings };
  } catch {
    warnings.push('JSON is not parseable — printed as-is');
    return { format: 'json', markdown: source, tables: [], warnings };
  }
}

function readTextDocument(
  raw: Buffer,
  format: TextDocumentFormat
): Omit<ReadDocumentResult, 'images'> {
  const source = raw
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
  if (format === 'csv' || format === 'tsv') return readDelimitedDocument(source, format);
  if (format === 'json') return readJsonDocument(source);

  const warnings: string[] = [];
  let markdown: string;
  let title: string | undefined;
  if (format === 'html') {
    const scripts = (source.match(/<script\b/gi) ?? []).length;
    if (scripts)
      warnings.push(`${scripts} <script> block(s) stripped — dynamic content is not rendered`);
    title = extractHtmlTitle(source);
    const body = htmlToMarkdown(source);
    const headingTitle = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
    markdown = title && title !== headingTitle ? `# ${title}\n\n${body}` : body;
    title = title ?? headingTitle;
  } else {
    // markdown / text / yaml — already readable; do not invent a document shape.
    markdown = source;
    if (format === 'markdown') title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() || undefined;
  }
  if (!markdown.trim()) warnings.push('document body is empty');
  return { format, markdown, tables: [], warnings, ...(title ? { title } : {}) };
}
