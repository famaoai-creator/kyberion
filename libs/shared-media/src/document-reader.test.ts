/**
 * document-reader: the one pdf / pptx / docx / xlsx / html / md / txt / csv /
 * json / yaml → Markdown path shared by `pnpm kyberion read`,
 * media:document_digest and ingest:parse_document.
 * Fixtures are synthesized in memory (and one uniquely named sharedTmp dir).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import ExcelJS from 'exceljs';
import {
  assertReadableOfficeBytes,
  DELIMITED_TABLE_MAX_ROWS,
  inferDocumentFormat,
  isUnmappableTextLayer,
  readDocument,
  unmappableTextRatio,
} from '@agent/core/media/document-reader';
import { generateNativePdf } from './native-pdf-engine/engine.js';
import { pathResolver } from '@agent/core/path-resolver';
import { safeMkdir, safeReadFile, safeRmSync, safeWriteFile } from '@agent/core/secure-io';

const PML_NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function pptxFixture(): Buffer {
  const zip = new AdmZip();
  const add = (name: string, xml: string) => zip.addFile(name, Buffer.from(xml, 'utf8'));
  add(
    'ppt/presentation.xml',
    `<p:presentation ${PML_NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`
  );
  add(
    'ppt/_rels/presentation.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="${REL}/slide" Target="slides/slide1.xml"/></Relationships>`
  );
  add(
    'ppt/slides/slide1.xml',
    `<p:sld ${PML_NS}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Board Meeting</a:t></a:r></a:p></p:txBody></p:sp>` +
      '<p:pic><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>'
  );
  add(
    'ppt/slides/_rels/slide1.xml.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="${REL}/image" Target="../media/image1.png"/></Relationships>`
  );
  zip.addFile('ppt/media/image1.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return zip.toBuffer();
}

function docxFixture(): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    '[Content_Types].xml',
    Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    )
  );
  zip.addFile(
    '_rels/.rels',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`
    )
  );
  zip.addFile(
    'word/document.xml',
    Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Incident Report</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>Line one</w:t></w:r><w:r><w:br/><w:t>Line two</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Time</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Event</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>0:32</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Stopped</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '</w:body></w:document>'
    )
  );
  return zip.toBuffer();
}

async function xlsxFixture(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Deals');
  sheet.addRow(['Deal', 'Amount']);
  sheet.addRow(['Alpha', 100]);
  workbook.addWorksheet('Scratch').state = 'hidden';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

const PDF_STANDARD_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function md5(data: Buffer): Buffer {
  return createHash('md5').update(data).digest();
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Uint8Array.from({ length: 256 }, (_, idx) => idx);
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function encryptedPdfFixture(input: {
  userPassword?: string;
  ownerPassword: string;
  pages: string[];
  title?: string;
}): Buffer {
  const userPwd = input.userPassword ?? '';
  const padPassword = (pwd: string): Buffer =>
    Buffer.concat([Buffer.from(pwd, 'latin1'), PDF_STANDARD_PADDING]).subarray(0, 32);

  const fileId = Buffer.from('0123456789abcdef', 'hex');
  const permissions = -44;
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(permissions, 0);

  const ownerKey = md5(padPassword(input.ownerPassword || userPwd)).subarray(0, 5);
  const ownerEntry = rc4(ownerKey, padPassword(userPwd));
  const encKey = md5(Buffer.concat([padPassword(userPwd), ownerEntry, pBuf, fileId])).subarray(
    0,
    5
  );
  const userEntry = rc4(encKey, PDF_STANDARD_PADDING);

  const objectKey = (objNum: number): Buffer => {
    const suffix = Buffer.alloc(5);
    suffix.writeUIntLE(objNum, 0, 3);
    return md5(Buffer.concat([encKey, suffix])).subarray(0, 10);
  };

  const pageCount = input.pages.length;
  const fontObjId = 3 + pageCount;
  const firstContentId = fontObjId + 1;
  const pageRefs = Array.from({ length: pageCount }, (_, i) => `${3 + i} 0 R`).join(' ');

  const chunks: Buffer[] = [
    Buffer.from(
      `%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n` +
        `2 0 obj<< /Type /Pages /Kids [${pageRefs}] /Count ${pageCount} >>endobj\n`,
      'latin1'
    ),
  ];

  for (let i = 0; i < pageCount; i += 1) {
    const pageObjId = 3 + i;
    const contentObjId = firstContentId + i;
    chunks.push(
      Buffer.from(
        `${pageObjId} 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ` +
          `/Contents ${contentObjId} 0 R /Resources << /Font << /F1 ${fontObjId} 0 R >> >> >>endobj\n`,
        'latin1'
      )
    );
  }

  chunks.push(
    Buffer.from(
      `${fontObjId} 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n`,
      'latin1'
    )
  );

  for (let i = 0; i < pageCount; i += 1) {
    const contentObjId = firstContentId + i;
    const pageText = input.pages[i];
    const plainStream = Buffer.from(
      pageText ? `BT /F1 12 Tf 72 720 Td (${pageText}) Tj ET` : '',
      'latin1'
    );
    const encStream = rc4(objectKey(contentObjId), plainStream);
    chunks.push(
      Buffer.from(`${contentObjId} 0 obj<< /Length ${encStream.length} >>stream\n`, 'latin1'),
      encStream,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    );
  }

  let nextObjId = firstContentId + pageCount;
  let infoRef = '';
  if (input.title) {
    const infoObjId = nextObjId;
    nextObjId += 1;
    const titleHex = rc4(objectKey(infoObjId), Buffer.from(input.title, 'latin1')).toString('hex');
    chunks.push(Buffer.from(`${infoObjId} 0 obj<< /Title <${titleHex}> >>endobj\n`, 'latin1'));
    infoRef = ` /Info ${infoObjId} 0 R`;
  }

  const encryptObjId = nextObjId;
  nextObjId += 1;
  chunks.push(
    Buffer.from(
      `${encryptObjId} 0 obj<< /Filter /Standard /V 1 /R 2 /O <${ownerEntry.toString('hex')}> ` +
        `/U <${userEntry.toString('hex')}> /P ${permissions} >>endobj\n`,
      'latin1'
    )
  );

  const fileIdHex = fileId.toString('hex');
  chunks.push(
    Buffer.from(
      `trailer<< /Size ${nextObjId} /Root 1 0 R${infoRef} /Encrypt ${encryptObjId} 0 R ` +
        `/ID [<${fileIdHex}><${fileIdHex}>] >>\n%%EOF\n`,
      'latin1'
    )
  );

  return Buffer.concat(chunks);
}

describe('document-reader', () => {
  let workDir = '';

  beforeAll(() => {
    workDir = pathResolver.sharedTmp(`document-reader-test-${randomUUID()}`);
    safeMkdir(workDir, { recursive: true });
  });

  afterAll(() => {
    if (workDir) safeRmSync(workDir, { recursive: true, force: true });
  });

  it('infers formats from extensions and rejects others', () => {
    expect(inferDocumentFormat('a/b/Deck.PPTX')).toBe('pptx');
    expect(inferDocumentFormat('book.xlsm')).toBe('xlsx');
    expect(inferDocumentFormat('page.HTM')).toBe('html');
    expect(inferDocumentFormat('README.markdown')).toBe('markdown');
    expect(inferDocumentFormat('notes.txt')).toBe('text');
    expect(inferDocumentFormat('data.csv')).toBe('csv');
    expect(inferDocumentFormat('rows.TSV')).toBe('tsv');
    expect(inferDocumentFormat('config.json')).toBe('json');
    expect(inferDocumentFormat('policy.yaml')).toBe('yaml');
    expect(inferDocumentFormat('policy.yml')).toBe('yaml');
    expect(inferDocumentFormat('archive.mhtml')).toBeUndefined();
  });

  it('reads html into Markdown with the <title> as heading and flags stripped scripts', async () => {
    const html =
      '<!doctype html><html><head><title>Q3 &amp; Plan</title><script>alert(1)</script></head>' +
      '<body><h2>Goals</h2><ul><li>Grow</li><li>Hire</li></ul>' +
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>';
    const result = await readDocument(Buffer.from(html), 'html');
    expect(result.format).toBe('html');
    expect(result.title).toBe('Q3 & Plan');
    expect(result.markdown).toMatch(/^# Q3 & Plan\n\n## Goals/);
    expect(result.markdown).toContain('- Grow\n- Hire');
    expect(result.markdown).toContain('| 1 | 2 |');
    expect(result.markdown).not.toContain('alert');
    expect(result.warnings).toEqual([expect.stringMatching(/1 <script> block/)]);
    expect(result.tables).toEqual([]);
  });

  it('reads markdown and text as-is and warns on an empty body', async () => {
    const md = await readDocument(Buffer.from('\uFEFFintro\r\n# Title\r\n\nbody'), 'markdown');
    expect(md).toMatchObject({ format: 'markdown', title: 'Title', warnings: [] });
    expect(md.markdown).toBe('intro\n# Title\n\nbody');
    const text = await readDocument(Buffer.from('# not a title\n'), 'text');
    expect(text.title).toBeUndefined();
    expect(text.markdown).toBe('# not a title\n');
    const empty = await readDocument(Buffer.from('<html><body> </body></html>'), 'html');
    expect(empty.warnings).toContain('document body is empty');
  });

  it('pretty-prints JSON, leaves YAML as-is, and turns small CSV/TSV into tables', async () => {
    const json = await readDocument(Buffer.from('{"b":1,"a":2}'), 'json');
    expect(json).toMatchObject({ format: 'json', warnings: [] });
    expect(json.markdown).toBe('{\n  "b": 1,\n  "a": 2\n}\n');

    const badJson = await readDocument(Buffer.from('{not-json'), 'json');
    expect(badJson.markdown).toBe('{not-json');
    expect(badJson.warnings).toEqual([expect.stringMatching(/not parseable/)]);

    const yaml = await readDocument(Buffer.from('name: kyberion\nenabled: true\n'), 'yaml');
    expect(yaml).toMatchObject({ format: 'yaml', warnings: [] });
    expect(yaml.markdown).toBe('name: kyberion\nenabled: true\n');

    const csv = await readDocument(Buffer.from('Name,Score\n"Alpha, Inc",10\nBeta,20\n'), 'csv');
    expect(csv.format).toBe('csv');
    expect(csv.markdown).toContain('| Name | Score |');
    expect(csv.markdown).toContain('| Alpha, Inc | 10 |');
    expect(csv.tables).toEqual([{ name: 'csv', markdown: csv.markdown }]);

    const tsv = await readDocument(Buffer.from('a\tb\n1\t2\n'), 'tsv');
    expect(tsv.markdown).toContain('| a | b |');
    expect(tsv.markdown).toContain('| 1 | 2 |');

    const wideHeader = Array.from({ length: 41 }, (_, i) => `c${i}`).join(',');
    const large = await readDocument(
      Buffer.from(
        `${wideHeader}\n${Array.from({ length: DELIMITED_TABLE_MAX_ROWS }, () => 'x').join(',')}\n`
      ),
      'csv'
    );
    expect(large.markdown.startsWith('c0,')).toBe(true);
    expect(large.warnings.join(' ')).toMatch(/left as-is/);
  });

  it('reads pptx slides and flags images that were not OCR’d', async () => {
    const result = await readDocument(pptxFixture(), 'pptx');
    expect(result.title).toBe('Board Meeting');
    expect(result.markdown).toContain('## Slide 1: Board Meeting');
    expect(result.markdown).toContain("_1 image(s) not OCR'd_");
    expect(result.warnings.join(' ')).toMatch(/not OCR/);
  });

  it('prefers OOXML File Properties title over the first pptx shape', async () => {
    const zip = new AdmZip(pptxFixture());
    zip.addFile(
      'docProps/core.xml',
      Buffer.from(
        '<?xml version="1.0"?><cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Board Pack 2026</dc:title></cp:coreProperties>',
        'utf8'
      )
    );
    const result = await readDocument(zip.toBuffer(), 'pptx');
    expect(result.title).toBe('Board Pack 2026');
    expect(result.markdown.startsWith('# Board Pack 2026')).toBe(true);
    expect(result.markdown).toContain('## Slide 1: Board Meeting');
  });

  it('reads docx headings, line breaks and tables', async () => {
    const result = await readDocument(docxFixture(), 'docx');
    expect(result.title).toBe('Incident Report');
    expect(result.markdown).toContain('Line one\nLine two');
    expect(result.markdown).toContain('| 0:32 | Stopped |');
  });

  it('exports only the pictures shown in live DOCX text', async () => {
    const zip = new AdmZip(docxFixture());
    const picture = (id: string) => `<w:r><w:pict><v:imagedata r:id="${id}"/></w:pict></w:r>`;
    zip.addFile(
      'word/document.xml',
      Buffer.from(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:v="urn:schemas-microsoft-com:vml"><w:body>` +
          `<w:p>${picture('rLive')}<w:del>${picture('rDeleted')}</w:del></w:p></w:body></w:document>`
      )
    );
    const imageRel = (id: string, target: string) =>
      `<Relationship Id="${id}" Type="${REL}/image" Target="media/${target}"/>`;
    zip.addFile(
      'word/_rels/document.xml.rels',
      Buffer.from(
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          imageRel('rLive', 'live.png') +
          imageRel('rDeleted', 'deleted.png') +
          '</Relationships>'
      )
    );
    zip.addFile('word/media/live.png', Buffer.from('live'));
    zip.addFile('word/media/deleted.png', Buffer.from('deleted'));

    const result = await readDocument(zip.toBuffer(), 'docx', {
      imagesDir: path.join(workDir, 'docx-images'),
    });
    expect(result.markdown).toContain('_[image: media/live.png]_');
    expect(result.markdown).not.toContain('deleted.png');
    expect(result.images).toHaveLength(1);
    expect(result.warnings).toContain(
      '1 picture(s) not OCR’d — pass --ocr to read text inside them'
    );
  });

  it('prefers OOXML File Properties title over the first docx heading', async () => {
    const zip = new AdmZip(docxFixture());
    zip.addFile(
      'docProps/core.xml',
      Buffer.from(
        '<?xml version="1.0"?><cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>File Properties Title</dc:title></cp:coreProperties>',
        'utf8'
      )
    );
    const result = await readDocument(zip.toBuffer(), 'docx');
    expect(result.title).toBe('File Properties Title');
    expect(result.markdown.startsWith('# File Properties Title')).toBe(true);
    expect(result.markdown).toContain('# Incident Report');
  });

  it('reads a docx File Properties title when the body has no heading', async () => {
    const zip = new AdmZip();
    zip.addFile(
      '[Content_Types].xml',
      Buffer.from(
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'
      )
    );
    zip.addFile(
      '_rels/.rels',
      Buffer.from(
        `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`
      )
    );
    zip.addFile(
      'docProps/core.xml',
      Buffer.from(
        '<?xml version="1.0"?><cp:coreProperties xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>取締役会資料</dc:title></cp:coreProperties>'
      )
    );
    zip.addFile(
      'word/document.xml',
      Buffer.from(
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>本文だけの段落。</w:t></w:r></w:p></w:body></w:document>'
      )
    );
    const result = await readDocument(zip.toBuffer(), 'docx');
    expect(result.title).toBe('取締役会資料');
    expect(result.markdown.startsWith('# 取締役会資料')).toBe(true);
  });

  it('reads xlsx sheets as tables and reports hidden sheets', async () => {
    const result = await readDocument(await xlsxFixture(), 'xlsx');
    expect(result.tables.map((table) => table.name)).toEqual(['Deals']);
    expect(result.markdown).toContain('| Alpha | 100 |');
    expect(result.warnings).toEqual(['hidden sheets not read: Scratch']);
  });

  it('reads an xlsx workbook title from File Properties', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.title = 'Quarterly Numbers';
    workbook.addWorksheet('Data').addRow(['Metric', 'Value'], ['Alpha', 1]);
    const result = await readDocument(Buffer.from(await workbook.xlsx.writeBuffer()), 'xlsx');
    expect(result.title).toBe('Quarterly Numbers');
    expect(result.markdown.startsWith('# Quarterly Numbers')).toBe(true);
    expect(result.markdown).toContain('## Data');
  });

  it('renders xlsx numbers with their number formats', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Profit');
    sheet.addRow(['Metric', 'Value']);
    sheet.addRow(['Margin', 0.334794339836785]).getCell(2).numFmt = '0.0%';
    sheet.addRow(['Revenue', 41593000]).getCell(2).numFmt = '#,##0';
    sheet.addRow(['Delta', -28957]).getCell(2).numFmt = '#,##0;"▲"#,##0';
    sheet.addRow(['Raw', 0.332425738938115]);
    const result = await readDocument(Buffer.from(await workbook.xlsx.writeBuffer()), 'xlsx');
    expect(result.markdown).toContain('| Margin | 33.5% |');
    expect(result.markdown).toContain('| Revenue | 41,593,000 |');
    expect(result.markdown).toContain('| Delta | ▲28,957 |');
    expect(result.markdown).toContain('| Raw | 0.3324257389 |');
  });

  it('flags raw-byte mojibake as an unmappable text layer but passes clean prose', () => {
    // What a CID font without /ToUnicode decodes to: control bytes + Latin-1.
    const mojibake = Array.from({ length: 40 }, (_, i) => String.fromCharCode((i * 37) % 256)).join(
      ''
    );
    expect(isUnmappableTextLayer(mojibake)).toBe(true);
    expect(unmappableTextRatio(mojibake).control).toBeGreaterThan(0.02);

    expect(isUnmappableTextLayer('一般に公開されているAndroidアプリを解析し、')).toBe(false);
    expect(isUnmappableTextLayer('Quarterly report — revenu prévu, naïve façade.')).toBe(false);
    expect(isUnmappableTextLayer('')).toBe(false);
  });

  it('reads a pdf from a repository path without surfacing the author', async () => {
    const pdfPath = path.join(workDir, 'report.pdf');
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: '2026-01-01T00:00:00.000Z',
        source: { format: 'markdown', body: 'Quarterly revenue grew.', title: 'Quarterly Review' },
        metadata: { title: 'Quarterly Review', author: 'Jane Example' },
      } as unknown as Parameters<typeof generateNativePdf>[0],
      pdfPath,
      { compress: false, xmpMetadata: true }
    );
    const result = await readDocument(pdfPath, 'pdf');
    expect(result.title).toBe('Quarterly Review');
    expect(result.markdown).toContain('Quarterly revenue grew.');
    expect(result.markdown).not.toContain('Jane Example');
  });

  it('does not surface the writer placeholder as a PDF title', async () => {
    const pdfPath = path.join(workDir, 'untitled.pdf');
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: '2026-01-01T00:00:00.000Z',
        source: { format: 'markdown', body: 'no title body' },
      } as unknown as Parameters<typeof generateNativePdf>[0],
      pdfPath,
      { compress: false, xmpMetadata: false }
    );
    const result = await readDocument(pdfPath, 'pdf');
    expect(result.title).toBeUndefined();
    expect(result.markdown.startsWith('# ')).toBe(false);
    expect(result.markdown).toContain('no title body');
  });

  it('reads Info titles with escaped parentheses through kyberion read', async () => {
    const pdfPath = path.join(workDir, 'parens.pdf');
    safeWriteFile(
      pdfPath,
      `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (Report \\(Draft\\)) >>endobj
trailer<< /Size 7 /Root 1 0 R /Info 6 0 R >>
%%EOF
`
    );
    const result = await readDocument(pdfPath, 'pdf');
    expect(result.title).toBe('Report (Draft)');
    expect(result.markdown.startsWith('# Report (Draft)')).toBe(true);
  });

  it('reads owner-encrypted multi-page PDFs via pdf.js fallback and warns', async () => {
    const pdfBuf = encryptedPdfFixture({
      ownerPassword: 'owner-secret',
      title: 'Encrypted Report',
      pages: ['First page owner locked', 'Second page owner locked'],
    });
    const result = await readDocument(pdfBuf, 'pdf');
    expect(result.title).toBe('Encrypted Report');
    expect(result.markdown.startsWith('# Encrypted Report')).toBe(true);
    expect(result.markdown).toContain('<!-- Page 1 -->');
    expect(result.markdown).toContain('First page owner locked');
    expect(result.markdown).toContain('<!-- Page 2 -->');
    expect(result.markdown).toContain('Second page owner locked');
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/encrypted.*pdf\.js fallback/i)])
    );
  });

  it('rejects user-password-protected PDFs with an actionable error', async () => {
    const pdfBuf = encryptedPdfFixture({
      userPassword: 'user-secret',
      ownerPassword: 'owner-secret',
      title: 'Locked Report',
      pages: ['Confidential page'],
    });
    await expect(readDocument(pdfBuf, 'pdf')).rejects.toThrow(/password-protected/);
  });

  it('flags empty-text owner-encrypted PDFs and renders page images when requested', async () => {
    const pdfBuf = encryptedPdfFixture({
      ownerPassword: 'owner-secret',
      pages: [''],
    });
    const withoutImages = await readDocument(pdfBuf, 'pdf');
    expect(withoutImages.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/encrypted.*pdf\.js fallback/i),
        expect.stringMatching(/page 1: text layer is unreadable/i),
      ])
    );

    const imagesDir = path.join(workDir, 'encrypted-renders');
    const withImages = await readDocument(pdfBuf, 'pdf', { imagesDir });
    expect(withImages.images).toHaveLength(1);
    expect(withImages.images[0].location).toBe('page 1');
    const pngBytes = safeReadFile(withImages.images[0].path, { encoding: null }) as Buffer;
    expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  it('handles unencrypted multi-page PDFs with a blank middle page without false warnings', async () => {
    const pdf = Buffer.from(
      `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 6 0 R >> >> >>endobj
4 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R /Resources << /Font << /F1 6 0 R >> >> >>endobj
5 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 9 0 R /Resources << /Font << /F1 6 0 R >> >> >>endobj
6 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
7 0 obj<< /Length 47 >>stream
BT /F1 12 Tf 72 720 Td (Page One) Tj ET
endstream endobj
8 0 obj<< /Length 0 >>stream

endstream endobj
9 0 obj<< /Length 49 >>stream
BT /F1 12 Tf 72 720 Td (Page Three) Tj ET
endstream endobj
trailer<< /Size 10 /Root 1 0 R >>
%%EOF
`,
      'latin1'
    );
    const result = await readDocument(pdf, 'pdf');
    expect(result.markdown).toContain('Page One');
    expect(result.markdown).toContain('Page Three');
    expect(result.warnings).toEqual([]);
  });

  it('rejects password-protected Office bytes and paths outside the repository', async () => {
    const encrypted = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(504),
    ]);
    expect(() => assertReadableOfficeBytes(encrypted, 'xlsx')).toThrow(/password-protected/);
    await expect(readDocument(encrypted, 'docx')).rejects.toThrow(/password-protected/);
    await expect(readDocument('/etc/hosts', 'pdf')).rejects.toThrow(/RESOURCE_PATH_SCOPE/);
  });

  it('leaves nothing behind in its staging area', async () => {
    const pdfPath = path.join(workDir, 'again.pdf');
    safeWriteFile(
      pdfPath,
      safeReadFile(path.join(workDir, 'report.pdf'), { encoding: null }) as Buffer
    );
    await readDocument(pdfPath, 'pdf');
    const staging = pathResolver.sharedTmp('document-reader');
    const { safeExistsSync, safeReaddir } = await import('@agent/core/secure-io');
    const leftovers = safeExistsSync(staging) ? safeReaddir(staging) : [];
    expect(leftovers.filter((name: string) => name.startsWith('pdf-'))).toEqual([]);
  });
});
