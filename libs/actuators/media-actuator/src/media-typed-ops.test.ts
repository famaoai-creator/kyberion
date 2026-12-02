/**
 * Typed media op params / context: the parsers and guards that replaced the
 * `any` reads, and the security-relevant inputs they now reject before any
 * file is written (tenant path segments, artifact roles/classes/names, tiers,
 * unreadable publication verification).
 */
import { describe, expect, it } from 'vitest';
import { withExecutionContextAsync } from '@agent/core';
import { handleAction } from './index.js';
import type { MediaAction } from './media-pipeline-helpers.js';
import {
  isPathSegmentSlug,
  parseDesignDefaults,
  parseParagraphReplacements,
  parseTierParam,
} from './media-op-params.js';
import { summarizeCompiledRender } from './media-document-pipeline-helpers.js';
import { toReportBrief } from './media-report-shared.js';

async function runStep(
  type: 'capture' | 'transform' | 'apply',
  op: string,
  params: Record<string, unknown>,
  context: Record<string, unknown> = {}
) {
  const action = { action: 'pipeline', context, steps: [{ type, op, params }] } as MediaAction;
  return withExecutionContextAsync('mission_controller', () => handleAction(action));
}

describe('media op param parsers', () => {
  it('parseTierParam keeps tiers, defaults absent values and rejects others', () => {
    expect(parseTierParam('op', 'confidential', 'public')).toBe('confidential');
    expect(parseTierParam('op', undefined, 'public')).toBe('public');
    expect(() => parseTierParam('op', 'secret', 'public')).toThrow();
    expect(() => parseTierParam('op', ['public'], 'public')).toThrow();
  });

  it('isPathSegmentSlug accepts slugs and rejects traversal', () => {
    expect(isPathSegmentSlug('acme-bank')).toBe(true);
    expect(isPathSegmentSlug('__pptx_sink_persist_test')).toBe(true);
    expect(isPathSegmentSlug('../public')).toBe(false);
    expect(isPathSegmentSlug('a/b')).toBe(false);
    expect(isPathSegmentSlug('..')).toBe(false);
  });

  it('parseDesignDefaults accepts boolean / object and rejects other shapes', () => {
    expect(parseDesignDefaults('op', true)).toBe(true);
    expect(parseDesignDefaults('op', { font: 'x' })).toEqual({ font: 'x' });
    expect(parseDesignDefaults('op', undefined)).toBeUndefined();
    expect(() => parseDesignDefaults('op', 'yes')).toThrow();
  });

  it('parseParagraphReplacements validates entries and mode', () => {
    expect(
      parseParagraphReplacements('op', 'replacements', [
        { original: 'a', replacement: 'b', mode: 'contains' },
      ])
    ).toEqual([{ original: 'a', replacement: 'b', mode: 'contains' }]);
    expect(() =>
      parseParagraphReplacements('op', 'replacements', [
        { original: 'a', replacement: 'b', mode: 'regex' },
      ])
    ).toThrow();
    expect(() => parseParagraphReplacements('op', 'replacements', { original: 'a' })).toThrow();
  });
});

describe('generate_document diagnostics', () => {
  it('reports not_applicable for non-PPTX formats instead of an empty PPTX pass', () => {
    const docx = summarizeCompiledRender({
      protocolKind: 'docx',
      format: 'docx',
      protocol: { version: '1', body: [{ type: 'paragraph' }, { type: 'paragraph' }] },
    } as Parameters<typeof summarizeCompiledRender>[0]);
    expect(docx).toMatchObject({ status: 'not_applicable', format: 'docx', blockCount: 2 });
  });
});

describe('toReportBrief', () => {
  it('reads report fields and keeps structured section fields', () => {
    const brief = toReportBrief({
      title: 'T',
      payload: {
        summary: 'S',
        sections: [{ heading: 'H', body: ['p'], metrics: [{ label: 'm' }] }, 'junk'],
      },
    });
    expect(brief.title).toBe('T');
    expect(brief.payload.summary).toBe('S');
    expect(brief.payload.sections[0]).toMatchObject({ heading: 'H', metrics: [{ label: 'm' }] });
    expect(brief.payload.sections[1]).toEqual({});
  });

  it('rejects a brief without a sections list', () => {
    expect(() => toReportBrief({ payload: { sections: 'x' } })).toThrow(/sections is not an array/);
    expect(() => toReportBrief({})).toThrow(/sections is missing/);
  });
});

describe('security-relevant media params', () => {
  it('save_brand_to_confidential refuses a tenant slug that leaves the tenant directory', async () => {
    const result = await runStep(
      'apply',
      'save_brand_to_confidential',
      { tenant_slug: '../public' },
      { active_theme: { name: 'x', colors: {} } }
    );
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('is not a tenant slug');
  });

  it('register_artifact refuses an undeclared role', async () => {
    const result = await runStep('apply', 'register_artifact', {
      path: 'package.json',
      tenant_slug: 'kyberion',
      role: 'ecosystem_architect',
    });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('is not a governed artifact writer role');
  });

  it('register_artifact refuses an artifact class that is not a retention class', async () => {
    const result = await runStep('apply', 'register_artifact', {
      path: 'package.json',
      tenant_slug: 'kyberion',
      artifact_class: '../../escape',
    });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('is not a retention artifact class');
  });

  it('register_artifact refuses a name with .. segments', async () => {
    const result = await runStep('apply', 'register_artifact', {
      path: 'package.json',
      tenant_slug: 'kyberion',
      name: '../../outside.json',
    });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('.. path segment');
  });

  it('visual_review_delivery_gate blocks an unreadable verification instead of ignoring it', async () => {
    const result = await runStep(
      'transform',
      'visual_review_delivery_gate',
      { from: 'review' },
      {
        review: {
          status: 'passed',
          delivery_status: 'deliverable',
          review_outcome: 'clean',
          error_count: 0,
          artifact_verification: ['not', 'a', 'record'],
        },
      }
    );
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('present but not readable');
  });

  it('pptx_render_check rejects an unknown tier', async () => {
    const result = await runStep(
      'capture',
      'pptx_render_check',
      { tier: 'everyone' },
      { last_pptx_design: { slides: [] } }
    );
    expect(result.status).toBe('failed');
  });
});
