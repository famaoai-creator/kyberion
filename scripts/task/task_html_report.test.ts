import { expect, it } from 'vitest';
import { renderTaskHtmlReport } from './task_html_report.js';

it('renders a self-contained cost report without activating document-supplied markup', () => {
  const html = renderTaskHtmlReport({
    title: 'Draft <Estimate>',
    subtitle: 'Review unverified rates',
    markdown:
      '## Workload\n\n| Item | Quantity |\n| --- | ---: |\n| Storage | 10 |\n\n<iframe src="https://example.test"></iframe>\n\n[Remote](https://example.test)',
    designSystemId: 'executive-standard',
  });
  expect(html).toContain('Draft &lt;Estimate&gt;');
  expect(html).toContain('<h2>Workload</h2>');
  expect(html).toContain('<table>');
  expect(html).not.toContain('<iframe');
  expect(html).not.toContain('<a href');
  expect(html).toContain("default-src 'none'");
});
