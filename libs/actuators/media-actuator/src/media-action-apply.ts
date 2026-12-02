import { logger } from '@agent/core/core';
import {
  assertSafeRepositoryPath,
  safeWriteFile,
  safeMkdir,
  safeExistsSync,
  safeStat,
  safeExec,
  safeReadFile,
} from '@agent/core/secure-io';
import { pathResolver } from '@agent/core/path-resolver';
import {
  loadTenantDesignOverrideIndex,
  type TenantDesignOverrideIndex,
} from '@agent/core/organization/tenant-design-resolver';
import { isRecord } from '@agent/core/foundation';
import { retry } from '@agent/core/async-utils';
import {
  filterPptxSlides,
  generateNativeDocx,
  generateNativePdf,
  generateNativePptx,
  generateNativeXlsx,
  patchPptxText,
  patchPptxParagraphs,
} from '@agent/shared-media/media-contracts';
import {
  assertMediaProtocolLayoutReady,
  enforceMediaPptxTextFit,
  recordedLayoutDiagnostics,
  summarizeCompiledRender,
  summarizeMediaPptxLayout,
} from './media-document-pipeline-helpers.js';
import {
  readScopedArtifactIndex,
  scopedArtifactDir,
  SCOPED_ARTIFACT_INDEX_FILENAME,
  isGovernedArtifactRole,
  isRetentionArtifactClass,
  writeScopedArtifact,
  type ScopedArtifactScope,
} from '@agent/core/workforce/artifact-store';
import {
  optionalText,
  isPathSegmentSlug,
  optionalTextList,
  parseDesignDefaults,
  parseMediaOpParams,
  parseParagraphReplacements,
  parseSlideIndexList,
  parseTextReplacementMap,
  parseTierParam,
  type MediaResolve,
} from './media-op-params.js';
import {
  ctxString,
  isDocxDesignLike,
  isPdfRenderLike,
  isPptxDesignLike,
  type MediaPipelineContext,
} from './media-pipeline-context.js';

/** A subtitle shape selector: a shape name or a shape index. */
function shapeSelector(op: string, value: unknown): string | number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' || typeof value === 'number') return value;
  throw new Error(
    `${op}: subtitle_shape is neither a shape name nor an index — the subtitle could not be matched | next: pass the shape name or its index | evidence: subtitle_shape=${typeof value}`
  );
}

/** Replacement slides: replacePptxSlides rejects an empty or non-list value with its own evidence. */
function slideList(value: unknown): ReplacementSlide[] {
  return Array.isArray(value) ? value : [];
}

/** An object slot or field, or {} — for reading optional nested fields. */
const rec = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** tenant-override.json written by save_brand_to_confidential. */
interface BrandTenantOverride {
  _meta: string;
  design_system_id: string;
  matchers: string[];
  theme: string;
  layout_template_id?: string;
  layout_template_catalog?: string;
  extracted_theme?: { colors: unknown; fonts: unknown };
  branding?: { brand_name: string; logo_url?: string; tone?: string };
  theme_pack_path?: string;
}
import { registerPresentationPreferenceProfileOp } from './presentation-preference-ops.js';
import {
  assertPptxPackageWrite,
  parsePackageCheckLevel,
  slideRenamePartMap,
  writePptxParts,
  type PptxPartMap,
} from './pptx-package.js';
import {
  replacePptxSlides,
  resolveReplaceSlidesTheme,
  type ReplacementSlide,
} from './pptx-replace-slides.js';
import {
  warnLegacyMediaOp,
  buildUnifiedDocumentBrief,
  normalizeDiagramDocumentBrief,
} from './media-document-helpers.js';
import { buildMermaidConfig } from './media-diagram-helpers.js';
import {
  resolveDiagramSource,
  resolveDiagramTheme,
  deriveLayoutTemplateFromPptxDesign,
} from './media-diagram-render-helpers.js';
import { normalizeXlsxDesignProtocol } from './media-spreadsheet-pipeline-helpers.js';
import * as path from 'node:path';
import {
  ensureParentDir,
  loadDocumentCompositionCatalog,
  resolveObjectInput,
  compileBriefToDesignProtocol,
  loadThemeCatalog,
} from './media-design-protocol.js';

import {
  cloneJsonValue,
  buildRetryOptions,
  loadJsonValue,
  loadLayoutTemplateCatalog,
} from './media-layout-runtime.js';
import { opCapture, PDF_PYPDF_OPS } from './media-action-capture.js';
import { renderCompiledProtocol, renderDiagramDocumentBrief } from './media-design-protocol.js';

/**
 * Every governed PPTX write refuses a package PowerPoint would have to repair.
 * Edit writers pass the source deck as baseline, so only defects the write
 * introduces block it; inherited ones are logged. `package_check` (error |
 * warn | never) is the operator override.
 */
function pptxPackageGuard(
  op: string,
  level: unknown,
  baseline?: () => Buffer | undefined,
  partMap?: PptxPartMap
) {
  return {
    beforeWrite: (buffer: Buffer) =>
      void assertPptxPackageWrite(buffer, op, {
        baseline: baseline?.(),
        level: parsePackageCheckLevel(op, level),
        partMap,
      }),
  };
}

/** filterPptxSlides emits keepIndices[i] (slideN.xml number) as slide{i+1}.xml and rewrites the slide list. */
function filterSlidesPartMap(keepIndices: number[]): PptxPartMap {
  const renames = new Map(
    keepIndices.map((oldIdx, i) => [
      `ppt/slides/slide${oldIdx}.xml`,
      `ppt/slides/slide${i + 1}.xml`,
    ])
  );
  return slideRenamePartMap(renames, ['ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels']);
}

function readPptxSource(sourcePath: string): () => Buffer {
  return () => safeReadFile(sourcePath, { encoding: null }) as Buffer;
}

/** The original package a rawParts protocol was extracted from (slides unpatched). */
interface RawPartsProtocol {
  rawParts?: Record<string, unknown>;
  slides?: Array<{ id?: unknown; rawSlideXml?: string; rawSlideRelsXml?: string } | undefined>;
}

function rawPartsBaseline(protocol: RawPartsProtocol | undefined): Buffer | undefined {
  const rawParts = protocol?.rawParts;
  if (!rawParts || typeof rawParts !== 'object' || Object.keys(rawParts).length === 0) {
    return undefined;
  }
  const parts = new Map<string, Buffer>();
  for (const [name, base64] of Object.entries(rawParts)) {
    parts.set(name, Buffer.from(String(base64), 'base64'));
  }
  for (const slide of protocol?.slides ?? []) {
    const n = parseInt(String(slide?.id ?? '').match(/\d+/)?.[0] ?? '0', 10);
    if (!n) continue;
    if (slide.rawSlideXml)
      parts.set(`ppt/slides/slide${n}.xml`, Buffer.from(slide.rawSlideXml, 'utf8'));
    if (slide.rawSlideRelsXml) {
      parts.set(`ppt/slides/_rels/slide${n}.xml.rels`, Buffer.from(slide.rawSlideRelsXml, 'utf8'));
    }
  }
  return writePptxParts(parts);
}

function resolveReplaceSlidesThemeParam(rootDir: string, value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim()) return value;
  if (/\.json$/iu.test(value.trim())) {
    return loadJsonValue(path.resolve(rootDir, value.trim()));
  }
  const catalogTheme = loadThemeCatalog(rootDir)?.themes?.[value.trim()];
  if (!catalogTheme) {
    throw new Error(
      `pptx_replace_slides: theme '${value}' is neither a theme JSON path nor a media theme id — the palette cannot be resolved | next: pass a path to a theme JSON (e.g. a tenant design/theme.json) or a theme id from the media theme catalog | evidence: theme=${value}`
    );
  }
  return catalogTheme;
}

function resolveMediaRepositoryPath(rootDir: string, value: unknown, resolve: Function): string {
  return assertSafeRepositoryPath(path.resolve(rootDir, String(resolve(value))), {
    allowMissingLeaf: true,
  });
}

async function opApply(
  op: string,
  rawParams: unknown,
  ctx: MediaPipelineContext,
  resolve: MediaResolve
): Promise<MediaPipelineContext> {
  const rootDir = pathResolver.rootDir();
  if (PDF_PYPDF_OPS.has(op)) return opCapture(op, rawParams, ctx, resolve);
  const params = parseMediaOpParams(op, rawParams);
  const text = (field: string, value: unknown) => optionalText(op, field, resolve(value));
  const handlers: Record<string, () => Promise<MediaPipelineContext>> = {
    register_presentation_preference_profile: async () => {
      const result = registerPresentationPreferenceProfileOp({
        profile: params.profile !== undefined ? resolve(params.profile) : undefined,
        profile_path: params.profile_path ? text('profile_path', params.profile_path) : undefined,
        registry_path: params.registry_path
          ? text('registry_path', params.registry_path)
          : undefined,
      });
      return {
        ...ctx,
        [params.export_as || 'presentation_preference_profile_registered']: result,
      };
    },
    mermaid_render: async () => {
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const source = resolveDiagramSource(rootDir, params, ctx, resolve);
      ensureParentDir(outPath);

      const tempDir = pathResolver.sharedTmp(`actuators/media-actuator/diagram_${Date.now()}`);
      safeMkdir(tempDir, { recursive: true });

      const inputPath = path.join(tempDir, 'diagram.mmd');
      safeWriteFile(inputPath, source);

      const args = ['-i', inputPath, '-o', outPath];
      const activeTheme = resolveDiagramTheme(params, ctx);
      const mermaidConfig = buildMermaidConfig(
        activeTheme,
        params.background_color ? text('background_color', params.background_color) : undefined
      );
      const configPath = path.join(tempDir, 'mermaid.config.json');
      safeWriteFile(configPath, JSON.stringify(mermaidConfig, null, 2));
      args.push('-c', configPath);

      if (params.width) args.push('-w', String(resolve(params.width)));
      if (params.height) args.push('-H', String(resolve(params.height)));
      if (params.background_color) args.push('-b', String(resolve(params.background_color)));

      await retry(
        async () => safeExec('mmdc', args, { cwd: rootDir, timeoutMs: params.timeout_ms || 30000 }),
        buildRetryOptions()
      );

      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] Mermaid rendered at: ${outPath} (${stats.size} bytes).`);
      return ctx;
    },
    d2_render: async () => {
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const source = resolveDiagramSource(rootDir, params, ctx, resolve);
      ensureParentDir(outPath);

      const tempDir = pathResolver.sharedTmp(`actuators/media-actuator/diagram_${Date.now()}`);
      safeMkdir(tempDir, { recursive: true });

      const inputPath = path.join(tempDir, 'diagram.d2');
      safeWriteFile(inputPath, source);

      const args = [inputPath, outPath];
      if (params.layout) args.push('--layout', String(resolve(params.layout)));
      if (params.theme_id) args.push('--theme', String(resolve(params.theme_id)));
      if (params.sketch) args.push('--sketch');
      if (params.pad) args.push('--pad', String(resolve(params.pad)));

      await retry(
        async () => safeExec('d2', args, { cwd: rootDir, timeoutMs: params.timeout_ms || 30000 }),
        buildRetryOptions()
      );

      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] D2 rendered at: ${outPath} (${stats.size} bytes).`);
      return ctx;
    },
    document_diagram_render_from_brief: async () => {
      warnLegacyMediaOp(op);
      const rawBrief = resolveObjectInput(ctx, params, resolve, {
        paramKey: 'brief',
        fromKey: params.from,
        opName: 'document_diagram_render_from_brief',
      });
      const brief = normalizeDiagramDocumentBrief(rawBrief);
      const outPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );
      await renderDiagramDocumentBrief(rootDir, brief, outPath, params, ctx, resolve);
      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] Diagram rendered from brief at: ${outPath} (${stats.size} bytes).`);
      return ctx;
    },
    pptx_render: async () => {
      const designKey = params.design_from || 'last_pptx_design';
      const baseProtocol = ctx[designKey];
      if (!isPptxDesignLike(baseProtocol)) {
        throw new Error(
          `pptx_render: no PptxDesignProtocol at ctx.${designKey} — there is no deck to render | next: run the step that builds the design (brief_to_design_protocol, pptx_extract, deck_from_html) or pass design_from | evidence: design_from=${designKey}`
        );
      }
      // LE-01: a pipeline can opt the protocol into the engine design cascade
      // (or override per-key defaults) without editing the protocol JSON.
      const designDefaults = parseDesignDefaults(op, params.design_defaults);
      const protocol =
        designDefaults !== undefined ? { ...baseProtocol, designDefaults } : baseProtocol;
      assertMediaProtocolLayoutReady(protocol, {
        allowLayoutOverflow: params.allow_layout_overflow === true,
      });
      const textFit = enforceMediaPptxTextFit(protocol, {
        op: 'pptx_render',
        level: resolve(params.text_fit),
        allowLayoutOverflow: params.allow_layout_overflow === true,
      });
      const outPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );

      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });

      await retry(
        async () =>
          generateNativePptx(
            protocol,
            outPath,
            pptxPackageGuard('pptx_render', resolve(params.package_check), () =>
              rawPartsBaseline(protocol)
            )
          ),
        buildRetryOptions()
      );

      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] PPTX rendered at: ${outPath} (${stats.size} bytes).`);
      return {
        ...ctx,
        [params.export_as || 'media_render_diagnostics']: {
          ...(recordedLayoutDiagnostics(protocol) || summarizeMediaPptxLayout(protocol)),
          textFit,
        },
      };
    },
    pptx_patch: async () => {
      const sourcePath = resolveMediaRepositoryPath(rootDir, params.source, resolve);
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const replacements = parseTextReplacementMap(
        op,
        'replacements',
        params.replacements || ctx[params.replacements_from || 'last_replacements'] || {}
      );

      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });

      patchPptxText(
        sourcePath,
        outPath,
        replacements,
        pptxPackageGuard('pptx_patch', resolve(params.package_check), readPptxSource(sourcePath))
      );

      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] PPTX patched at: ${outPath} (${stats.size} bytes).`);
      return ctx;
    },
    pptx_filter_slides: async () => {
      const sourcePath = resolveMediaRepositoryPath(rootDir, params.source, resolve);
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const keepIndices = parseSlideIndexList(
        op,
        'keep_indices',
        params.keep_indices || ctx[params.keep_indices_from || 'last_keep_indices'] || []
      );

      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });

      filterPptxSlides(
        sourcePath,
        outPath,
        keepIndices,
        pptxPackageGuard(
          'pptx_filter_slides',
          resolve(params.package_check),
          readPptxSource(sourcePath),
          filterSlidesPartMap(keepIndices)
        )
      );

      const stats = safeStat(outPath);
      logger.info(
        `✅ [MEDIA] PPTX filtered to slides [${keepIndices.join(',')}] at: ${outPath} (${stats.size} bytes).`
      );
      return ctx;
    },
    pptx_patch_paragraphs: async () => {
      const sourcePath = resolveMediaRepositoryPath(rootDir, params.source, resolve);
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const replacements = parseParagraphReplacements(
        op,
        'paragraph_replacements',
        params.paragraph_replacements ||
          ctx[params.replacements_from || 'last_paragraph_replacements'] ||
          []
      );

      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });

      const result = patchPptxParagraphs(
        sourcePath,
        outPath,
        replacements,
        pptxPackageGuard(
          'pptx_patch_paragraphs',
          resolve(params.package_check),
          readPptxSource(sourcePath)
        )
      );

      const stats = safeStat(outPath);
      logger.info(
        `✅ [MEDIA] PPTX paragraph-patched (${result.match_count} matches across ${result.modified_slides.length} slide(s)) at: ${outPath} (${stats.size} bytes).`
      );
      return ctx;
    },
    pptx_replace_slides: async () => {
      const sourcePath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const outPath = resolveMediaRepositoryPath(rootDir, params.out, resolve);
      const catalog = loadThemeCatalog(rootDir);
      const theme = resolveReplaceSlidesTheme(
        resolveReplaceSlidesThemeParam(rootDir, resolve(params.theme)),
        catalog?.themes?.[catalog?.default_theme]
      );
      const result = replacePptxSlides(safeReadFile(sourcePath, { encoding: null }) as Buffer, {
        replace_index: Number(resolve(params.replace_index)),
        template_index:
          params.template_index !== undefined ? Number(resolve(params.template_index)) : undefined,
        subtitle_shape:
          params.subtitle_shape !== undefined
            ? shapeSelector(op, resolve(params.subtitle_shape))
            : undefined,
        theme,
        slides: slideList(resolve(params.slides)),
        package_check: parsePackageCheckLevel(op, resolve(params.package_check)),
      });
      if (!safeExistsSync(path.dirname(outPath)))
        safeMkdir(path.dirname(outPath), { recursive: true });
      safeWriteFile(outPath, result.buffer);
      logger.info(
        `✅ [MEDIA] PPTX slide ${params.replace_index} replaced by ${result.slide_parts.length} slide(s) at: ${outPath} (${result.buffer.length} bytes).`
      );
      return {
        ...ctx,
        [params.export_as || 'pptx_replace_slides']: {
          path: outPath,
          slide_parts: result.slide_parts,
          removed_parts: result.removed_parts,
          body_zone: result.body_zone,
        },
      };
    },
    xlsx_render: async () => {
      const xlsxProtocol = normalizeXlsxDesignProtocol(
        ctx[params.design_from || 'last_xlsx_design']
      );
      const xlsxOutPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );
      if (!safeExistsSync(path.dirname(xlsxOutPath)))
        safeMkdir(path.dirname(xlsxOutPath), { recursive: true });
      await retry(async () => generateNativeXlsx(xlsxProtocol, xlsxOutPath), buildRetryOptions());
      const xlsxStats = safeStat(xlsxOutPath);
      logger.info(`✅ [MEDIA] XLSX rendered at: ${xlsxOutPath} (${xlsxStats.size} bytes).`);
      return ctx;
    },
    docx_render: async () => {
      const docxKey = params.design_from || 'last_docx_design';
      const docxProtocol = ctx[docxKey];
      if (!isDocxDesignLike(docxProtocol)) {
        throw new Error(
          `docx_render: no DocxDesignProtocol at ctx.${docxKey} — there is no document to render | next: run the step that builds the design or pass design_from | evidence: design_from=${docxKey}`
        );
      }
      const docxOutPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );
      if (!safeExistsSync(path.dirname(docxOutPath)))
        safeMkdir(path.dirname(docxOutPath), { recursive: true });
      await retry(async () => generateNativeDocx(docxProtocol, docxOutPath), buildRetryOptions());
      const docxStats = safeStat(docxOutPath);
      logger.info(`✅ [MEDIA] DOCX rendered at: ${docxOutPath} (${docxStats.size} bytes).`);
      return ctx;
    },
    pdf_render: async () => {
      const pdfKey = params.design_from || 'last_pdf_design';
      const pdfProtocol = ctx[pdfKey];
      if (!isPdfRenderLike(pdfProtocol)) {
        throw new Error(
          `pdf_render: no PDF design at ctx.${pdfKey} — there is no document to render | next: run the step that builds the design or pass design_from | evidence: design_from=${pdfKey}`
        );
      }
      const pdfOptions = isRecord(params.options) ? params.options : undefined;
      const pdfOutPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );
      if (!safeExistsSync(path.dirname(pdfOutPath)))
        safeMkdir(path.dirname(pdfOutPath), { recursive: true });
      await retry(
        async () => generateNativePdf(pdfProtocol, pdfOutPath, pdfOptions),
        buildRetryOptions()
      );
      const pdfStats = safeStat(pdfOutPath);
      logger.info(`✅ [MEDIA] PDF rendered at: ${pdfOutPath} (${pdfStats.size} bytes).`);
      return ctx;
    },
    register_artifact: async () => {
      const sourcePath = resolveMediaRepositoryPath(
        rootDir,
        text('path', params.path) || text('from', params.from) || '',
        resolve
      );
      if (!safeExistsSync(sourcePath))
        throw new Error(`register_artifact: source file not found: ${sourcePath}`);
      const scope: ScopedArtifactScope = {};
      if (params.system === true) scope.system = true;
      const tenantSlug = text('tenant_slug', params.tenant_slug) || ctxString(ctx, 'tenant_slug');
      const organizationId =
        text('organization_id', params.organization_id) || ctxString(ctx, 'organization_id');
      // Mission scope is explicit-only: pipeline context mission ids are often
      // ad-hoc labels, and writeScopedArtifact rejects unresolvable missions.
      const missionId = text('mission_id', params.mission_id);
      const projectId = text('project_id', params.project_id);
      const taskId = text('task_id', params.task_id);
      const sessionId = text('session_id', params.session_id);
      if (tenantSlug) scope.tenant = tenantSlug;
      if (organizationId) scope.organization = organizationId;
      if (projectId) scope.project = projectId;
      if (missionId) scope.mission = missionId;
      if (taskId) scope.task = taskId;
      if (sessionId) scope.session = sessionId;
      if (!Object.keys(scope).length)
        throw new Error(
          'register_artifact: a scope is required (tenant_slug, organization_id, mission_id, project_id, task_id, session_id, or system:true)'
        );
      const artifactClassInput = resolve(params.artifact_class) || 'export';
      if (!isRetentionArtifactClass(artifactClassInput)) {
        throw new Error(
          `register_artifact: artifact_class '${String(artifactClassInput)}' is not a retention artifact class — it becomes a directory of the artifact path | next: use one of the storage-retention-catalog classes (e.g. export, report) | evidence: artifact_class=${String(artifactClassInput)}`
        );
      }
      const artifactClass = artifactClassInput;
      const name = text('name', params.name) || path.basename(sourcePath);
      if (name.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
        throw new Error(
          `register_artifact: name '${name}' has an empty, . or .. path segment — it would address a file outside the artifact directory | next: pass a relative name such as report.pdf or sub/report.pdf | evidence: name=${name}`
        );
      }
      const bytes = safeReadFile(sourcePath, { encoding: null }) as Buffer;
      const roleInput = resolve(params.role);
      if (
        roleInput !== undefined &&
        roleInput !== null &&
        roleInput !== '' &&
        !isGovernedArtifactRole(roleInput)
      ) {
        throw new Error(
          `register_artifact: role '${String(roleInput)}' is not a governed artifact writer role — the write would assume an undeclared authority | next: omit role or use a store-writer role | evidence: role=${String(roleInput)}`
        );
      }
      const role = isGovernedArtifactRole(roleInput) ? roleInput : undefined;
      const tier = parseTierParam(op, resolve(params.tier), 'confidential');
      const ifExists = text('if_exists', params.if_exists) || 'append';
      if (ifExists === 'reuse') {
        const { dir, scope_kind } = scopedArtifactDir(scope, artifactClass, tier);
        const indexPath = path.join(dir, '..', SCOPED_ARTIFACT_INDEX_FILENAME);
        const target = path.join(dir, ...name.split('/'));
        if (
          safeExistsSync(target) &&
          (safeReadFile(target, { encoding: null }) as Buffer).equals(bytes)
        ) {
          const indexed = readScopedArtifactIndex(scope, tier).find(
            (row) =>
              row.artifact_class === artifactClass &&
              row.name === name &&
              row.scope_kind === scope_kind
          );
          if (indexed) {
            logger.info(
              `[MEDIA] Artifact reused (identical): ${indexed.path} (class=${artifactClass}, scope_kind=${scope_kind})`
            );
            const key = params.export_as || 'registered_artifact';
            return {
              ...ctx,
              [key]: {
                name,
                artifact_class: artifactClass,
                repo_relative_path: indexed.path,
                index_path: indexPath,
                scope_kind,
                scope,
                reused: true,
              },
            };
          }
        }
      }
      const result = writeScopedArtifact({
        scope,
        artifact_class: artifactClass,
        name,
        content: bytes,
        format: 'buffer',
        tier,
        ...(role ? { role } : {}),
      });
      let metaEntry: unknown;
      const meta = params.meta && typeof params.meta === 'object' ? params.meta : null;
      if (meta) {
        const metaResult = writeScopedArtifact({
          scope,
          artifact_class: 'report',
          name: `${name}.meta.json`,
          content: meta,
          tier,
          ...(role ? { role } : {}),
        });
        metaEntry = {
          repo_relative_path: metaResult.repo_relative_path,
          index_path: metaResult.index_path,
        };
      }
      logger.info(
        `✅ [MEDIA] Artifact registered: ${result.repo_relative_path} (class=${artifactClass}, scope_kind=${result.scope_kind})`
      );
      const key = params.export_as || 'registered_artifact';
      return {
        ...ctx,
        [key]: {
          name,
          artifact_class: artifactClass,
          repo_relative_path: result.repo_relative_path,
          index_path: result.index_path,
          scope_kind: result.scope_kind,
          scope,
          ...(metaEntry ? { meta: metaEntry } : {}),
        },
      };
    },
    generate_document: async () => {
      const fromKey = text('from', params.from) || 'last_json';
      const inlineData = isRecord(params.data) ? params.data : {};
      const fromValue = ctx[fromKey];
      const source = isRecord(params.brief) ? params.brief : isRecord(fromValue) ? fromValue : {};
      const renderTarget = String(
        params.render_target || source.render_target || inlineData.render_target || ''
      ).trim();
      const profileId = String(
        params.profile_id || source.document_profile || inlineData.document_profile || ''
      ).trim();
      const brief = buildUnifiedDocumentBrief(
        rootDir,
        {
          profileId,
          renderTarget,
          source,
          data: inlineData,
        },
        loadDocumentCompositionCatalog
      );
      const compiled = compileBriefToDesignProtocol(rootDir, brief);
      const outPath = resolveMediaRepositoryPath(
        rootDir,
        params.path || params.output_path,
        resolve
      );
      const packageCheck = parsePackageCheckLevel(op, resolve(params.package_check));
      await renderCompiledProtocol(compiled, outPath, {
        ...(isRecord(params.options) ? params.options : {}),
        ...(packageCheck !== undefined ? { package_check: packageCheck } : {}),
      });
      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] Unified document generated at: ${outPath} (${stats.size} bytes).`);
      return {
        ...ctx,
        [params.export_as || 'media_render_diagnostics']: summarizeCompiledRender(compiled),
      };
    },
    write_file: async () => {
      const content = (params.from ? ctx[params.from] : undefined) || params.content;
      if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
        throw new Error(
          `write_file: content is ${content === undefined ? 'missing' : 'not text'} — only text or bytes can be written | next: pass content as a string, or from = a context key holding one | evidence: content=${typeof content}`
        );
      }
      safeWriteFile(resolveMediaRepositoryPath(rootDir, params.path, resolve), content);
      return ctx;
    },
    drawio_write: async () => {
      const outPath = resolveMediaRepositoryPath(rootDir, params.path, resolve);
      const content = ctx[params.from || 'last_drawio_document'] || resolve(params.content);
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error('drawio_write requires XML content via params.from or params.content');
      }
      ensureParentDir(outPath);
      safeWriteFile(outPath, content);
      const stats = safeStat(outPath);
      logger.info(`✅ [MEDIA] Draw.io document written at: ${outPath} (${stats.size} bytes).`);
      return ctx;
    },
    save_brand_to_confidential: async () => {
      // Writes tenant-override.json + layout-templates.json to confidential tier,
      // then registers the tenant in knowledge/confidential/tenants/index.json.
      const tenantSlug = text('tenant_slug', params.tenant_slug) || ctxString(ctx, 'tenant_slug');
      if (!tenantSlug) throw new Error('save_brand_to_confidential: tenant_slug is required');
      // The slug becomes a path segment: `../public` would land the brand in the public tier.
      if (!isPathSegmentSlug(tenantSlug)) {
        throw new Error(
          `save_brand_to_confidential: tenant_slug '${tenantSlug}' is not a tenant slug — it would address a path outside knowledge/confidential/<tenant>/ | next: pass the registered tenant slug (letters, digits, _ . -, no path separators) | evidence: tenant_slug=${tenantSlug}`
        );
      }
      const brandName =
        text('brand_name', params.brand_name) || ctxString(ctx, 'brand_name') || tenantSlug;
      const matcherInput = params.matchers
        ? optionalTextList(
            op,
            'matchers',
            Array.isArray(params.matchers) ? params.matchers : resolve(params.matchers)
          )
        : undefined;
      const matchers: string[] =
        matcherInput === undefined
          ? [brandName.toLowerCase()]
          : Array.isArray(matcherInput)
            ? matcherInput
            : [matcherInput];
      const dsId =
        text('design_system_id', params.design_system_id) ||
        ctxString(ctx, 'design_system_id') ||
        'executive-standard';
      const theme = rec(ctx[text('theme_from', params.theme_from) || 'active_theme']);
      const webThemeValue =
        ctx[text('web_theme_from', params.web_theme_from) || 'active_web_theme'] ||
        ctx.active_web_theme ||
        null;
      const webTheme = rec(webThemeValue);
      const webSnapshot =
        ctx[text('web_from', params.web_from) || 'web_snapshot'] || ctx.active_web_snapshot || null;
      const layoutGeo = rec(ctx[text('layout_from', params.layout_from) || 'last_layout_geometry']);
      const pptxDesignValue =
        ctx[text('pptx_from', params.pptx_from) || 'source_pptx_design'] ||
        ctx.active_pptx_design ||
        null;
      const pptxDesign = rec(pptxDesignValue);
      const isWebPack = Boolean(webThemeValue);
      const webHeritageValue: unknown = webTheme.web
        ? cloneJsonValue(webTheme.web)
        : webSnapshot
          ? cloneJsonValue(webSnapshot)
          : null;
      const webHeritage = rec(webHeritageValue);
      const webLayoutTemplatesValue =
        webTheme.layout_templates || webHeritage.layout_templates || null;
      const webLayoutTemplates = rec(webLayoutTemplatesValue);
      const extractedTemplateValue: unknown =
        layoutGeo.template ||
        (pptxDesignValue ? deriveLayoutTemplateFromPptxDesign(pptxDesignValue) : null);
      const extractedTemplate = rec(extractedTemplateValue);
      const layoutGeometry = rec(layoutGeo.geometry);

      const confDir = resolveMediaRepositoryPath(
        rootDir,
        `knowledge/confidential/${tenantSlug}/design`,
        resolve
      );
      safeMkdir(confDir, { recursive: true });

      // 1. Build and write layout-templates.json
      const templateId = `${tenantSlug}-extracted`;
      const needsNewTemplate = isWebPack ? true : layoutGeo.needs_new_template !== false;
      const webTemplates = rec(webLayoutTemplates.templates);
      const webTemplate = webLayoutTemplates.templates
        ? webTemplates[String(webLayoutTemplates.default)] ||
          webTemplates[Object.keys(webTemplates)[0]]
        : null;
      const templatePayload = rec(
        isWebPack
          ? webTemplate || {
              chrome: {
                viewport: webHeritage.viewport || null,
                background: webHeritage.background || null,
                container: webHeritage.container || null,
              },
              hero: webHeritage.hero || {},
              body_zones: webHeritage.body_zones || {},
              web: webHeritageValue || {},
            }
          : extractedTemplateValue || {
              chrome: layoutGeometry.chrome || {},
              hero: {},
              body_zones: {},
            }
      );
      if (needsNewTemplate && (layoutGeo.geometry || extractedTemplateValue || isWebPack)) {
        const pubCatalog = loadLayoutTemplateCatalog(rootDir);
        const baseTemplate = rec(
          pubCatalog.templates?.[String(layoutGeo.recommended_template_id || 'corporate-standard')]
        );
        const newTemplate = {
          chrome: { ...rec(baseTemplate.chrome), ...rec(templatePayload.chrome) },
          hero: { ...rec(baseTemplate.hero), ...rec(templatePayload.hero) },
          body_zones: { ...rec(baseTemplate.body_zones), ...rec(templatePayload.body_zones) },
          ...(templatePayload.web ? { web: cloneJsonValue(templatePayload.web) } : {}),
          _meta: isWebPack
            ? `Auto-extracted from Web heritage for ${brandName}. Review layout before production use.`
            : `Auto-extracted from PPTX for ${brandName}. Review geometry before production use.`,
        };
        const layoutCatalog = {
          version: '1.0.0',
          default: templateId,
          templates: { [templateId]: newTemplate },
        };
        safeWriteFile(
          path.join(confDir, 'layout-templates.json'),
          JSON.stringify(layoutCatalog, null, 2)
        );
        logger.info(`[BRAND_IMPORT] Wrote confidential layout-templates.json for ${tenantSlug}`);
      }

      // 2. Build and write tenant-override.json
      const matchedTemplateId = layoutGeo.matched_template_id;
      const usedTemplateId = needsNewTemplate
        ? templateId
        : (typeof matchedTemplateId === 'string' && matchedTemplateId) || templateId;
      const override: BrandTenantOverride = {
        _meta: `Auto-imported brand profile for ${brandName}. Review before production use.`,
        design_system_id: dsId,
        matchers,
        theme: `${tenantSlug}-imported`,
      };
      if (needsNewTemplate) {
        override.layout_template_id = templateId;
        override.layout_template_catalog = `knowledge/confidential/${tenantSlug}/design/layout-templates.json`;
      } else {
        override.layout_template_id = usedTemplateId;
      }
      const extractedTheme = rec(webTheme.theme || theme.theme || theme);
      if (extractedTheme.colors || extractedTheme.fonts) {
        override.extracted_theme = { colors: extractedTheme.colors, fonts: extractedTheme.fonts };
      }
      const logoUrl = text('logo_url', params.logo_url);
      if (logoUrl)
        override.branding = {
          brand_name: brandName,
          logo_url: logoUrl,
          tone: 'professional-enterprise',
        };
      else override.branding = { brand_name: brandName };
      if (pptxDesignValue || theme.pptx || webThemeValue) {
        override.theme_pack_path = `knowledge/confidential/${tenantSlug}/design/theme.json`;
      }

      safeWriteFile(path.join(confDir, 'tenant-override.json'), JSON.stringify(override, null, 2));
      logger.info(`[BRAND_IMPORT] Wrote confidential tenant-override.json for ${tenantSlug}`);

      const webThemeTheme = rec(webTheme.theme);
      const packTheme = {
        name: webThemeTheme.name || theme.name || brandName,
        colors: webThemeTheme.colors || theme.colors || {},
        fonts: webThemeTheme.fonts || theme.fonts || {},
        assets: {
          logo_url:
            logoUrl ||
            rec(webThemeTheme.assets).logo_url ||
            rec(theme.assets).logo_url ||
            undefined,
        },
      };
      const packHeritage = pptxDesignValue
        ? {
            canvas: cloneJsonValue(pptxDesign.canvas || null),
            master: cloneJsonValue(pptxDesign.master || null),
            rawThemeXml: pptxDesign.rawThemeXml || null,
            rawMasterXml: pptxDesign.rawMasterXml || null,
            rawMasterRelsXml: pptxDesign.rawMasterRelsXml || null,
            rawLayouts: Array.isArray(pptxDesign.rawLayouts)
              ? cloneJsonValue(pptxDesign.rawLayouts)
              : [],
            rawMasters: Array.isArray(pptxDesign.rawMasters)
              ? cloneJsonValue(pptxDesign.rawMasters)
              : [],
            masterMedia: Array.isArray(pptxDesign.masterMedia)
              ? cloneJsonValue(pptxDesign.masterMedia)
              : [],
            rawParts: pptxDesign.rawParts || null,
          }
        : theme.pptx
          ? cloneJsonValue(theme.pptx)
          : null;
      const geoTemplateId = String(
        layoutGeo.matched_template_id || layoutGeo.recommended_template_id || templateId
      );
      const packLayoutTemplates =
        isWebPack && webLayoutTemplatesValue
          ? cloneJsonValue(webLayoutTemplatesValue)
          : needsNewTemplate && extractedTemplateValue
            ? {
                version: '1.0.0',
                default: templateId,
                templates: {
                  [templateId]: {
                    chrome: { ...rec(extractedTemplate.chrome) },
                    hero: { ...rec(extractedTemplate.hero) },
                    body_zones: { ...rec(extractedTemplate.body_zones) },
                    _meta: `Derived from PPTX heritage for ${brandName}.`,
                  },
                },
              }
            : extractedTemplateValue
              ? {
                  version: '1.0.0',
                  default: geoTemplateId,
                  templates: {
                    [geoTemplateId]: cloneJsonValue(extractedTemplateValue),
                  },
                }
              : null;
      const themePack = {
        kind: isWebPack ? 'web-theme-pack' : 'pptx-theme-pack',
        version: '1.0.0',
        theme_id: `${tenantSlug}-imported`,
        brand_name: brandName,
        tenant_slug: tenantSlug,
        design_system_id: dsId,
        theme: packTheme,
        web: webHeritageValue,
        pptx: packHeritage,
        layout_templates: packLayoutTemplates,
        layout_template_id: usedTemplateId,
        layout_template_catalog: override.layout_template_catalog || null,
        source_theme_name: webThemeTheme.name || theme.name || null,
      };
      safeWriteFile(path.join(confDir, 'theme.json'), JSON.stringify(themePack, null, 2));
      logger.info(`[BRAND_IMPORT] Wrote confidential theme.json for ${tenantSlug}`);

      // 3. Update knowledge/confidential/tenants/index.json
      const registryPath = resolveMediaRepositoryPath(
        rootDir,
        'knowledge/confidential/tenants/index.json',
        resolve
      );
      let registry: TenantDesignOverrideIndex = { tenants: [] };
      try {
        registry = loadTenantDesignOverrideIndex(rootDir);
      } catch {
        /* create new */
      }
      const overridePath = `knowledge/confidential/${tenantSlug}/design/tenant-override.json`;
      const existing = registry.tenants.findIndex((t) => t.id === tenantSlug);
      if (existing >= 0)
        registry.tenants[existing] = { id: tenantSlug, override_path: overridePath };
      else registry.tenants.push({ id: tenantSlug, override_path: overridePath });
      safeWriteFile(registryPath, JSON.stringify(registry, null, 2));
      logger.info(`[BRAND_IMPORT] Updated confidential tenant registry for ${tenantSlug}`);

      logger.info(`✅ [BRAND_IMPORT] Brand saved to confidential tier → ${confDir}`);
      return ctx;
    },
    log: async () => {
      logger.info(`[MEDIA_LOG] ${resolve(params.message)}`);
      return ctx;
    },
  };
  const handler = handlers[op];
  return handler ? handler() : ctx;
}

export { opApply };
