import { Marked } from 'marked';
import { escapeHtml } from '@agent/core/foundation/text-escaping';
import { resolveCreativeDesign } from '@agent/core/creative-design-resolver';
import { safePublishExclusiveFileSync, safeReadFileSnapshot } from '@agent/core/secure-io';

export function renderTaskHtmlReport(input: {
  title: string;
  subtitle: string;
  markdown: string;
  designSystemId: string;
  tenantSlug?: string;
}): string {
  const { colors, fonts } = resolveCreativeDesign({
    surface: 'web',
    tenantSlug: input.tenantSlug,
    designSystemId: input.designSystemId,
  });
  const markdown = new Marked({
    renderer: {
      html: ({ text }) => escapeHtml(text),
      link: ({ text }) => escapeHtml(text),
      image: ({ text }) => escapeHtml(text),
    },
  });
  const body = markdown.parse(input.markdown, { async: false });
  const color = (value: string, fallback: string) =>
    /^#[a-f0-9]{6}$/iu.test(value) ? value : fallback;
  const font = /^[a-z0-9 ,_-]+$/iu.test(fonts.body) ? fonts.body : 'system-ui';
  return `<!doctype html>
<html lang="ja">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(input.title)}</title>
<style>
body { background:${color(colors.background, '#ffffff')}; color:${color(colors.text, '#0f172a')}; font: 16px/1.65 ${font}, system-ui; margin:0; }
main { max-width:70rem; padding:2rem; margin:auto; overflow-wrap:anywhere; }
header { border-bottom:3px solid ${color(colors.accent, '#0066cc')}; padding-bottom:1rem; }
table { border-collapse:collapse; width:100%; }
th,td { border:1px solid currentColor; padding:.45rem .7rem; text-align:left; }
pre { white-space:pre-wrap; }
@media print { main { padding:0 } }
</style>
<main><header><h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.subtitle)}</p></header>
<article>${body}</article></main>
</html>`;
}

export function publishTaskHtmlReport(input: {
  title: string;
  subtitle: string;
  summaryPath: string;
  outputPath: string;
  designSystemId: string;
  tenantSlug?: string;
}) {
  const markdown = safeReadFileSnapshot(input.summaryPath, 1024 * 1024).toString('utf8');
  if (!markdown.trim() || markdown.includes('[STUB]'))
    throw new Error('[TASK_REPORT_UNAVAILABLE] The cost breakdown requires a usable model result');
  safePublishExclusiveFileSync(input.outputPath, renderTaskHtmlReport({ ...input, markdown }));
}
