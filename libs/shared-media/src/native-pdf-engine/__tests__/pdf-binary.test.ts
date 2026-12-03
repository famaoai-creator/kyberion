import { describe, it, expect } from 'vitest';
import { generateNativePdf } from '../engine.js';
import { pickCjkFontSource } from '../primitives.js';
import { distillPdfDesign } from '@agent/core/media/pdf-utils';
import type {
  PdfDesignProtocol,
  PdfRenderOptions,
  PdfRenderProtocol,
} from '@agent/core/contracts/pdf-protocol';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'node:zlib';
import { pathResolver } from '@agent/core/path-resolver';
import {
  safeExistsSync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';

const OUT = pathResolver.sharedTmp('tests/native-pdf/test-native.pdf');

function ensureDir(p: string) {
  if (!fs.existsSync(path.dirname(p))) fs.mkdirSync(path.dirname(p), { recursive: true });
}

describe('Native PDF 2.0 Engine - Binary Generation', () => {
  // ── P0: Core PDF 2.0 structure ───────────────────────────

  it('should generate a valid PDF 2.0 binary with /W [1 4 2] cross-reference stream', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: {
          format: 'markdown',
          body: 'Hello Native PDF World!\nThis is a truly native PDF.',
          title: 'Native Test',
        },
      } as unknown as Parameters<typeof generateNativePdf>[0],
      OUT,
      { compress: false }
    );

    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('%PDF-2.0');
    expect(t).toContain('/Producer (Kyberion Native PDF 2.0 Engine)');
    expect(t).toContain('BT');
    expect(t).toContain('ET');
    expect(t).toContain('/Type /XRef');
    expect(t).toContain('/W [1 4 2]');
    expect(t).toContain('%%EOF');
  });

  it('should generate PDF with FlateDecode compressed content streams', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Compressed', title: 'C' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: true }
    );
    expect(fs.readFileSync(OUT, 'binary')).toContain('/Filter /FlateDecode');
  });

  it('should generate PDF without compression when disabled', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Uncompressed content test', title: 'U' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, xmpMetadata: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('(Uncompressed content test) Tj');
    expect(t).toContain('/Type /XRef');
  });

  it('should encode Unicode text as UTF-16BE hex strings', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'こんにちは世界', title: 'Unicode' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, unicode: true, embed_cjk_font: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('<FEFF');
    expect(t).toContain('3053'); // 'こ'
  });

  // Needs a CJK font (bundled NotoSansJP, Hiragino, or fonts-noto-cjk); skipped where absent.
  it.skipIf(!pickCjkFontSource())(
    'should embed a CJK subset font for Japanese text by default',
    async () => {
      ensureDir(OUT);
      const protocol = {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '日本語フォント埋め込み', title: 'Embed CJK' },
      } as unknown as Parameters<typeof generateNativePdf>[0];
      await generateNativePdf(protocol, OUT, { compress: false });
      const t = fs.readFileSync(OUT, 'binary');
      expect(t).toContain('/Subtype /Type0');
      expect(t).toContain('/Subtype /CIDFontType2');
      expect(t).toContain('/FontFile2');
      expect(t).toContain('/ToUnicode');
      expect(t).toContain('/Encoding /Identity-H');
    }
  );

  it('should generate PDF with precise coordinates from aesthetic elements', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'html', body: '' },
        content: { pages: [{ pageNumber: 1, width: 500, height: 500, text: '' }] },
        aesthetic: {
          elements: [{ type: 'text', x: 123, y: 456, text: 'PrecisePosition', fontSize: 10 }],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('1 0 0 1 123 44 Tm');
    expect(t).toContain('(PrecisePosition) Tj');
  });

  it('should distill positioned text elements back into the aesthetic layer', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '' },
        content: { pages: [{ pageNumber: 1, width: 500, height: 500, text: '' }] },
        aesthetic: {
          elements: [
            {
              type: 'heading',
              x: 72,
              y: 88,
              text: 'Document Title',
              fontSize: 24,
              fontName: 'Helvetica',
            },
            {
              type: 'text',
              x: 72,
              y: 132,
              text: 'Executive summary line',
              fontSize: 12,
              fontName: 'Helvetica',
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );

    const design = await distillPdfDesign(OUT, { aesthetic: true });
    expect(design.aesthetic?.elements?.length).toBeGreaterThanOrEqual(2);
    expect(design.aesthetic?.fonts).toContain('F1');
    expect(design.aesthetic?.elements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'heading',
          text: 'Document Title',
          x: expect.any(Number),
          y: expect.any(Number),
        }),
        expect.objectContaining({
          type: 'text',
          text: 'Executive summary line',
        }),
      ])
    );
  });

  // ── P1-1: XMP Metadata Stream ────────────────────────────

  it('should emit an XMP Metadata stream attached to the Catalog', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'XMP test', title: 'XMP Document' },
        metadata: { title: 'XMP Document', author: 'Kyberion', subject: 'Testing' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, xmpMetadata: true }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Type /Metadata');
    expect(t).toContain('/Subtype /XML');
    expect(t).toContain('<x:xmpmeta');
    expect(t).toContain('dc:title');
    expect(t).toContain('/Metadata');
  });

  it('reads non-ASCII XMP title and author back as UTF-8, not mojibake', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'XMP utf8', title: '取締役会資料' },
        metadata: { title: '取締役会資料', author: '監査部' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, xmpMetadata: true }
    );
    const design = await distillPdfDesign(OUT);
    expect(design.metadata?.title).toBe('取締役会資料');
    expect(design.metadata?.author).toBe('監査部');
  });

  it('reads title from a FlateDecode XMP metadata stream', async () => {
    ensureDir(OUT);
    const out = pathResolver.sharedTmp('tests/native-pdf/flate-xmp-title.pdf');
    const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Flate XMP Title</rdf:li></rdf:Alt></dc:title>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
    const compressed = zlib.deflateSync(Buffer.from(xmp, 'utf8'));
    const head = `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R /Metadata 7 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Producer (Test) >>endobj
7 0 obj<< /Type /Metadata /Subtype /XML /Filter /FlateDecode /Length ${compressed.length} >>stream
`;
    const tail = `
endstream
endobj
trailer<< /Size 8 /Root 1 0 R /Info 6 0 R >>
%%EOF
`;
    fs.writeFileSync(
      out,
      Buffer.concat([Buffer.from(head, 'binary'), compressed, Buffer.from(tail, 'binary')])
    );
    const design = await distillPdfDesign(out);
    expect(design.metadata?.title).toBe('Flate XMP Title');
  });

  it('reads classic xref tables via startxref (PdfCraft-aligned discovery)', async () => {
    ensureDir(OUT);
    const out = pathResolver.sharedTmp('tests/native-pdf/classic-xref.pdf');
    // Manually laid-out classic xref; offsets computed for the object bodies below.
    const objects = `1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 48 >>stream
BT /F1 12 Tf 72 720 Td (Classic Xref) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (Classic Title) >>endobj
`;
    const header = '%PDF-1.4\n';
    // Build with placeholder xref then patch offsets.
    const bodyStart = header.length;
    const parts: Array<{ id: number; text: string; offset: number }> = [];
    let cursor = bodyStart;
    for (const chunk of objects.split(/(?=\d+ 0 obj)/).filter(Boolean)) {
      const id = Number.parseInt(chunk, 10);
      parts.push({ id, text: chunk, offset: cursor });
      cursor += Buffer.byteLength(chunk, 'binary');
    }
    const xrefAt = cursor;
    let xref = 'xref\n0 7\n0000000000 65535 f \n';
    for (let id = 1; id <= 6; id += 1) {
      const p = parts.find((x) => x.id === id)!;
      xref += `${String(p.offset).padStart(10, '0')} 00000 n \n`;
    }
    xref += `trailer<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
    fs.writeFileSync(
      out,
      Buffer.concat([
        Buffer.from(header, 'binary'),
        ...parts.map((p) => Buffer.from(p.text, 'binary')),
        Buffer.from(xref, 'binary'),
      ])
    );
    const design = await distillPdfDesign(out);
    expect(design.metadata?.title).toBe('Classic Title');
    expect(design.content?.text).toContain('Classic Xref');
  });

  it('prefers Info /Title when XMP only carries a placeholder', async () => {
    ensureDir(OUT);
    const out = pathResolver.sharedTmp('tests/native-pdf/xmp-placeholder-vs-info.pdf');
    const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">PDF Specification</rdf:li></rdf:Alt></dc:title>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
    fs.writeFileSync(
      out,
      `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R /Metadata 7 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (Real Document Title) /Author (A) >>endobj
7 0 obj<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>stream
${xmp}
endstream
endobj
trailer<< /Size 8 /Root 1 0 R /Info 6 0 R >>
%%EOF
`
    );
    const design = await distillPdfDesign(out);
    expect(design.metadata?.title).toBe('Real Document Title');
  });

  it('reads Info Subject / Creator / Keywords with escaped parentheses', async () => {
    ensureDir(OUT);
    const out = pathResolver.sharedTmp('tests/native-pdf/info-subject-creator.pdf');
    fs.writeFileSync(
      out,
      `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (Main) /Subject (Topic \\(A\\)) /Creator (Word) /Keywords (a; b) /Author (Bob) >>endobj
trailer<< /Size 7 /Root 1 0 R /Info 6 0 R >>
%%EOF
`
    );
    const design = await distillPdfDesign(out);
    expect(design.metadata?.title).toBe('Main');
    expect(design.metadata?.subject).toBe('Topic (A)');
    expect(design.metadata?.creator).toBe('Word');
    expect(design.metadata?.keywords).toBe('a; b');
    expect(design.metadata?.author).toBe('Bob');
  });

  it('decodes Info titles with escaped parentheses and UTF-16BE literals', async () => {
    ensureDir(OUT);
    const escapedOut = pathResolver.sharedTmp('tests/native-pdf/escaped-parens-title.pdf');
    fs.writeFileSync(
      escapedOut,
      `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (Report \\(Draft\\)) /Author (Craft) >>endobj
trailer<< /Size 7 /Root 1 0 R /Info 6 0 R >>
%%EOF
`
    );
    expect((await distillPdfDesign(escapedOut)).metadata?.title).toBe('Report (Draft)');

    const utf16Out = pathResolver.sharedTmp('tests/native-pdf/utf16-literal-title.pdf');
    const title = '報告書タイトル';
    let octal = '\\376\\377';
    for (const ch of title) {
      const cp = ch.charCodeAt(0);
      octal += `\\${((cp >> 8) & 0xff).toString(8).padStart(3, '0')}\\${(cp & 0xff).toString(8).padStart(3, '0')}`;
    }
    fs.writeFileSync(
      utf16Out,
      `%PDF-1.7
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 44 >>stream
BT /F1 12 Tf 100 700 Td (Hello) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
6 0 obj<< /Title (${octal}) /Author (Word) >>endobj
trailer<< /Size 7 /Root 1 0 R /Info 6 0 R >>
%%EOF
`
    );
    expect((await distillPdfDesign(utf16Out)).metadata?.title).toBe(title);
  });

  it('should not emit XMP metadata when xmpMetadata is false', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'No XMP', title: 'No XMP' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, xmpMetadata: false }
    );
    expect(fs.readFileSync(OUT, 'binary')).not.toContain('/Type /Metadata');
  });

  // ── P1-2: Image XObject ──────────────────────────────────

  it('should embed a JPEG image as DCTDecode Image XObject', async () => {
    ensureDir(OUT);
    const jpegPath = pathResolver.sharedTmp('tests/native-pdf/test-pixel.jpg');
    if (!fs.existsSync(jpegPath)) {
      const j = Buffer.from([
        0xff,
        0xd8,
        0xff,
        0xe0,
        0x00,
        0x10,
        0x4a,
        0x46,
        0x49,
        0x46,
        0x00,
        0x01,
        0x01,
        0x00,
        0x00,
        0x01,
        0x00,
        0x01,
        0x00,
        0x00,
        0xff,
        0xdb,
        0x00,
        0x43,
        0x00,
        ...Array(64).fill(0x10),
        0xff,
        0xc0,
        0x00,
        0x0b,
        0x08,
        0x00,
        0x01,
        0x00,
        0x01,
        0x01,
        0x01,
        0x11,
        0x00,
        0xff,
        0xc4,
        0x00,
        0x1f,
        0x00,
        0x00,
        0x01,
        0x05,
        0x01,
        0x01,
        0x01,
        0x01,
        0x01,
        0x01,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x01,
        0x02,
        0x03,
        0x04,
        0x05,
        0x06,
        0x07,
        0x08,
        0x09,
        0x0a,
        0x0b,
        0xff,
        0xc4,
        0x00,
        0xb5,
        0x10,
        ...Array(179).fill(0x00),
        0xff,
        0xda,
        0x00,
        0x08,
        0x01,
        0x01,
        0x00,
        0x00,
        0x3f,
        0x00,
        0xf0,
        0x50,
        0xff,
        0xd9,
      ]);
      fs.writeFileSync(jpegPath, j);
    }
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: 'Image test',
              images: [{ path: jpegPath, x: 50, y: 50, width: 200, height: 150 }],
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Subtype /Image');
    expect(t).toContain('/Filter /DCTDecode');
    expect(t).toContain('/ColorSpace /Device');
    expect(t).toContain('/XObject');
    expect(t).toContain('/Im1 Do');
  });

  it('should distill JPEG image XObjects back into page images', async () => {
    ensureDir(OUT);
    const jpegPath = pathResolver.sharedTmp('tests/native-pdf/test-pixel.jpg');
    if (!fs.existsSync(jpegPath)) {
      throw new Error('Expected test JPEG fixture to exist.');
    }
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: '',
              images: [{ path: jpegPath, x: 50, y: 50, width: 200, height: 150 }],
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );

    const design = await distillPdfDesign(OUT, { aesthetic: true });
    expect(design.content?.pages?.[0]?.images?.length).toBeGreaterThanOrEqual(1);
    expect(design.content?.pages?.[0]?.images?.[0]).toEqual(
      expect.objectContaining({
        path: expect.stringMatching(/pdf-image-\d+\.jpg$/),
        x: expect.any(Number),
        y: expect.any(Number),
        width: expect.any(Number),
        height: expect.any(Number),
      })
    );
    expect(design.aesthetic?.elements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'image',
          x: expect.any(Number),
          y: expect.any(Number),
        }),
      ])
    );
  });

  it('should preserve Flate image soft masks as PNG alpha', async () => {
    const out = pathResolver.sharedTmp('tests/native-pdf/test-smask.pdf');
    ensureDir(out);
    const rgb = zlib.deflateSync(Buffer.from([255, 0, 0, 0, 255, 0]));
    const alpha = zlib.deflateSync(Buffer.from([255, 0]));
    const header = '%PDF-1.4\n';
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
      '4 0 obj\n<< /Length 24 >>\nstream\nq 2 0 0 1 0 0 cm /Im1 Do Q\nendstream\nendobj\n',
      Buffer.concat([
        Buffer.from(
          `5 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /SMask 6 0 R /Length ${rgb.length} >>\nstream\n`,
          'binary'
        ),
        rgb,
        Buffer.from('\nendstream\nendobj\n', 'binary'),
      ]),
      Buffer.concat([
        Buffer.from(
          `6 0 obj\n<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${alpha.length} >>\nstream\n`,
          'binary'
        ),
        alpha,
        Buffer.from('\nendstream\nendobj\n', 'binary'),
      ]),
      'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
    ];
    fs.writeFileSync(
      out,
      Buffer.concat([
        Buffer.from(header, 'binary'),
        ...objects.map((part) => (typeof part === 'string' ? Buffer.from(part, 'binary') : part)),
      ])
    );

    const design = await distillPdfDesign(out, { aesthetic: true });
    const image = design.content?.pages?.[0]?.images?.[0];
    expect(image).toEqual(
      expect.objectContaining({
        path: expect.stringMatching(/pdf-image-\d+\.png$/),
        width: expect.any(Number),
        height: expect.any(Number),
      })
    );
    const png = fs.readFileSync(image!.path);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    expect(png[25]).toBe(6);
  });

  // ── P1-4: Object Streams ─────────────────────────────────

  it('should pack objects into Object Streams when objectStreams is enabled', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Object stream test', title: 'ObjStm' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: true, objectStreams: true }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Type /ObjStm');
    expect(t).toContain('/W [1 4 2]');
    expect(t).toContain('%%EOF');
  });

  it('should distill text from PDFs that use object streams', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: {
          format: 'markdown',
          body: 'Object stream extraction test',
          title: 'ObjStm Extract',
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: true, objectStreams: true }
    );

    const design = await distillPdfDesign(OUT, { aesthetic: true });
    expect(design.content?.text).toContain('Object stream extraction test');
    expect(design.metadata?.pageCount).toBeGreaterThanOrEqual(1);
  });

  // ── P1-5: Page Labels ────────────────────────────────────

  it('should generate /PageLabels NumberTree', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Labels', title: 'L' },
        pageLabels: [
          { startIndex: 0, style: 'roman-lower' },
          { startIndex: 2, style: 'decimal', startValue: 1 },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/PageLabels');
    expect(t).toContain('/Nums');
    expect(t).toContain('/S /r');
    expect(t).toContain('/S /D');
  });

  // ── P2-1: Bookmarks / Outlines ───────────────────────────

  it('should generate /Outlines tree with /First /Last', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Chapter 1\n\nChapter 2' },
        content: {
          pages: [
            { pageNumber: 1, width: 595, height: 842, text: 'Chapter 1' },
            { pageNumber: 2, width: 595, height: 842, text: 'Chapter 2' },
          ],
        },
        outlines: [
          { title: 'Chapter 1', pageIndex: 0 },
          {
            title: 'Chapter 2',
            pageIndex: 1,
            children: [{ title: 'Section 2.1', pageIndex: 1, top: 700 }],
          },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Type /Outlines');
    expect(t).toContain('/First');
    expect(t).toContain('/Last');
    expect(t).toContain('/Dest');
    expect(t).toContain('/UseOutlines');
    // Titles encoded UTF-16BE
    expect(t).toContain('Chapter');
  });

  // ── P2-2: Annotations ────────────────────────────────────

  it('should generate Link annotation with URI action', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Click the link' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: 'Click the link',
              annotations: [
                {
                  type: 'Link',
                  rect: [50, 100, 200, 20],
                  uri: 'https://kyberion.ai',
                  borderWidth: 1,
                },
              ],
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Subtype /Link');
    expect(t).toContain('/S /URI');
    expect(t).toContain('kyberion.ai');
    expect(t).toContain('/Annots');
  });

  it('should generate Text annotation (sticky note)', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'See annotation' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: 'See annotation',
              annotations: [
                {
                  type: 'Text',
                  rect: [300, 100, 20, 20],
                  content: 'Important note',
                  title: 'Reviewer',
                },
              ],
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Subtype /Text');
    expect(t).toContain('/Contents');
    expect(t).toContain('/Open false');
  });

  // ── P2-3: Graphics State / Vectors ───────────────────────

  it('should generate vector rect with fill opacity and ExtGState', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: 'Vectors',
              vectors: [
                {
                  shape: { kind: 'rect', x: 50, y: 100, width: 200, height: 100 },
                  fillColor: [0.2, 0.4, 0.8],
                  strokeColor: [0, 0, 0],
                  lineWidth: 2,
                  fillOpacity: 0.5,
                  blendMode: 'Multiply',
                },
                {
                  shape: { kind: 'line', x1: 50, y1: 250, x2: 300, y2: 250 },
                  strokeColor: [1, 0, 0],
                  lineWidth: 1.5,
                  dashPattern: [4, 2],
                },
              ],
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('re'); // rect operator
    expect(t).toContain(' m '); // moveto
    expect(t).toContain(' l\n'); // lineto
    expect(t).toContain('/ca 0.5000'); // fill opacity
    expect(t).toContain('/BM /Multiply');
    expect(t).toContain('/ExtGState');
    expect(t).toContain('0.2000 0.4000 0.8000 rg'); // fill color (R G B rg)
  });

  // ── P2-4: Associated Files ────────────────────────────────

  it('should embed an associated file in /EmbeddedFiles', async () => {
    ensureDir(OUT);
    const dataPath = pathResolver.sharedTmp('tests/native-pdf/sample-data.json');
    fs.writeFileSync(dataPath, JSON.stringify({ key: 'value', version: 2 }));

    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Document with attachment' },
        associatedFiles: [
          {
            name: 'data.json',
            path: dataPath,
            mimeType: 'application/json',
            relationship: 'Data',
            description: 'Source data',
          },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/EmbeddedFile');
    expect(t).toContain('/Type /Filespec');
    expect(t).toContain('data.json');
    expect(t).toContain('/Names');
    expect(t).toContain('/EmbeddedFiles');
  });

  // ── P2-5: Form XObjects ───────────────────────────────────

  it('should define a /Form XObject with /BBox', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Form XObject test' },
        formXObjects: [
          {
            name: 'Logo',
            bbox: [0, 0, 100, 50],
            content: 'BT /F1 10 Tf 10 25 Td (Logo Content) Tj ET',
          },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Subtype /Form');
    expect(t).toContain('/BBox');
    expect(t).toContain('Logo Content');
  });

  // ── P2-6: Tagged PDF ─────────────────────────────────────

  it('should emit /MarkInfo and /StructTreeRoot for Tagged PDF', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Accessible document' },
        structTree: {
          tag: 'Document',
          children: [
            { tag: 'H1', actualText: 'Heading One', lang: 'en' },
            { tag: 'P', actualText: 'Paragraph text', lang: 'en' },
            { tag: 'Figure', alt: 'A descriptive image' },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/MarkInfo');
    expect(t).toContain('/Marked true');
    expect(t).toContain('/StructTreeRoot');
    expect(t).toContain('/Type /StructElem');
    expect(t).toContain('/S /Document');
    expect(t).toContain('/S /H1');
    expect(t).toContain('/S /Figure');
    expect(t).toContain('/Alt');
    expect(t).toContain('/ActualText');
  });

  // ── P3-1: AcroForms ──────────────────────────────────────

  it('should generate /AcroForm with text, checkbox, and dropdown fields', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Form document' },
        acroForm: {
          fields: [
            {
              name: 'FullName',
              type: 'text',
              rect: [50, 700, 200, 20],
              value: 'John Doe',
              pageIndex: 0,
            },
            {
              name: 'Agree',
              type: 'checkbox',
              rect: [50, 670, 15, 15],
              checked: true,
              pageIndex: 0,
            },
            {
              name: 'Country',
              type: 'dropdown',
              rect: [50, 640, 150, 20],
              options: ['Japan', 'USA', 'UK'],
              value: 'Japan',
              pageIndex: 0,
            },
          ],
          needAppearances: true,
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/AcroForm');
    expect(t).toContain('/FT /Tx'); // text field
    expect(t).toContain('/FT /Btn'); // checkbox
    expect(t).toContain('/FT /Ch'); // dropdown
    expect(t).toContain('/NeedAppearances true');
    expect(t).toContain('(FullName)');
    expect(t).toContain('/Subtype /Widget');
    expect(t).toContain('/Subtype /Form'); // Appearance Stream
  });

  it('should serialize non-ASCII form values and options safely', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Form document' },
        acroForm: {
          fields: [
            {
              name: '氏名',
              type: 'text',
              rect: [50, 700, 200, 20],
              value: '山田太郎',
              tooltip: '入力してください',
              pageIndex: 0,
            },
            {
              name: '国',
              type: 'dropdown',
              rect: [50, 640, 150, 20],
              options: ['日本', '米国', '英国'],
              value: '日本',
              pageIndex: 0,
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, embed_cjk_font: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('<FEFF');
    expect(t).toContain('5C71'); // 山
    expect(t).toContain('65E5'); // 日
    expect(t).not.toContain('山田太郎');
    expect(t).not.toContain('日本');
  });

  // ── P3-2: Optional Content Groups / Layers ───────────────

  it('should generate /OCProperties with ON/OFF layers', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Layered document' },
        layers: [
          { name: 'Background', visible: true, intent: 'View' },
          { name: 'Watermark', visible: false, intent: 'View' },
          { name: 'Comments', visible: true },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/OCProperties');
    expect(t).toContain('/Type /OCG');
    expect(t).toContain('/BaseState /ON');
    expect(t).toContain('/OFF');
    expect(t).toContain('Background');
    expect(t).toContain('Watermark');
  });

  // ── P3-3: Linearization ──────────────────────────────────

  it('should emit /Linearized dict when linearize option is enabled', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Web optimized PDF' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false, linearize: true }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Linearized 1.0');
    expect(t).toContain('/L ');
    expect(t).toContain('/N ');
  });

  // Encryption is explicitly unavailable until a complete security handler exists.
  it.each([
    { ownerPassword: 'synthetic-owner', userPassword: 'synthetic-user', algorithm: 'AES256' },
    { ownerPassword: '' },
    { userPassword: 'synthetic-user' },
    { permissions: 0 },
    {},
    null,
    false,
  ])('refuses explicit encryption without creating an output: %j', async (encrypt) => {
    const output = OUT + '.encryption-unsupported';
    safeRmSync(output, { force: true });
    try {
      for (const source of ['options', 'protocol'] as const) {
        // Invalid runtime values are intentional negative inputs, not valid render options.
        const renderOptions = { encrypt } as unknown as PdfRenderOptions;
        const protocol: PdfDesignProtocol = {
          version: '1.0.0',
          generatedAt: new Date().toISOString(),
          source: { format: 'markdown', body: 'Synthetic confidential sentinel' },
          ...(source === 'protocol' ? { renderOptions } : {}),
        };
        await expect(
          generateNativePdf(protocol, output, source === 'options' ? renderOptions : undefined)
        ).rejects.toThrow('PDF_ENCRYPTION_UNSUPPORTED');
        expect(safeExistsSync(output)).toBe(false);
      }
    } finally {
      safeRmSync(output, { recursive: true, force: true });
    }
  });

  it('refuses encryption before any output-path I/O and preserves an existing artifact', async () => {
    safeMkdir(path.dirname(OUT), { recursive: true });
    const original = Buffer.from('synthetic existing artifact bytes');
    const output = OUT + '.preserved';
    safeWriteFile(output, original);
    try {
      const protocol: PdfDesignProtocol = {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Synthetic confidential sentinel' },
        renderOptions: { encrypt: { userPassword: 'synthetic-user' } },
      };
      await expect(generateNativePdf(protocol, output, { encrypt: undefined })).rejects.toThrow(
        'PDF_ENCRYPTION_UNSUPPORTED'
      );
      expect(safeReadFile(output, { encoding: null })).toEqual(original);
      await expect(generateNativePdf(protocol, output + '/missing/target.pdf')).rejects.toThrow(
        'PDF_ENCRYPTION_UNSUPPORTED'
      );
    } finally {
      safeRmSync(output, { force: true });
    }
  });

  // ── P3-5: PDF MAC ─────────────────────────────────────────

  it('should append a PDF MAC token comment', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'MAC protected document' },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('%% PdfMac:');
    // MAC is a 64-char hex string (SHA-256)
    expect(t).toMatch(/%% PdfMac: [0-9A-F]{64}/);
  });

  // ── P3-7: Digital Signatures ──────────────────────────────

  it('should generate /Sig field annotation with /ByteRange placeholder', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Signed document' },
        signature: {
          subFilter: 'adbe.pkcs7.detached',
          signerName: 'Alice',
          reason: 'Approval',
          location: 'Tokyo',
          pageIndex: 0,
        },
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/Type /Sig');
    expect(t).toContain('/SubFilter /adbe.pkcs7.detached');
    expect(t).toContain('/ByteRange [0 0 0 0]');
    expect(t).toContain('/Contents <');
    expect(t).toContain('/AcroForm');
    expect(t).toContain('/SigFlags 3');
  });

  // ── Distill: outlines / annots / AcroForm (PdfCraft-aligned) ─

  it('should distill outlines, link annotations, and AcroForm fields', async () => {
    ensureDir(OUT);
    const distillOut = path.join(path.dirname(OUT), 'distill-structure.pdf');
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: 'Chapter body' },
        content: {
          pages: [
            {
              pageNumber: 1,
              width: 595,
              height: 842,
              text: 'Chapter body',
              annotations: [
                {
                  type: 'Link',
                  rect: [50, 100, 200, 20],
                  uri: 'https://kyberion.ai/docs',
                  borderWidth: 1,
                },
              ],
            },
          ],
        },
        outlines: [{ title: 'Chapter 1', pageIndex: 0 }],
        acroForm: {
          fields: [
            {
              name: 'FullName',
              type: 'text',
              rect: [50, 700, 200, 20],
              value: 'Ada',
              pageIndex: 0,
            },
          ],
        },
      } satisfies PdfRenderProtocol,
      distillOut,
      { compress: false }
    );

    const design = await distillPdfDesign(distillOut);
    expect(design.outlines?.some((o) => o.title.includes('Chapter'))).toBe(true);
    const links = design.content?.pages?.[0]?.annotations?.filter((a) => a.type === 'Link');
    expect(links?.some((a) => 'uri' in a && String(a.uri).includes('kyberion.ai'))).toBe(true);
    expect(design.acroForm?.fields?.some((f) => f.name.includes('FullName'))).toBe(true);
  });

  // ── P3-8: Document Parts ─────────────────────────────────

  it('should emit /DPartRoot with /DParts referencing page objects', async () => {
    ensureDir(OUT);
    await generateNativePdf(
      {
        version: '1.0.0',
        generatedAt: new Date().toISOString(),
        source: { format: 'markdown', body: '' },
        content: {
          pages: [
            { pageNumber: 1, width: 595, height: 842, text: 'Part 1 Page 1' },
            { pageNumber: 2, width: 595, height: 842, text: 'Part 1 Page 2' },
            { pageNumber: 3, width: 595, height: 842, text: 'Part 2 Page 1' },
          ],
        },
        documentParts: [
          { name: 'Introduction', pageIndices: [0, 1], metadata: { Author: 'Alice' } },
          { name: 'Appendix', pageIndices: [2] },
        ],
      } satisfies PdfRenderProtocol,
      OUT,
      { compress: false }
    );
    const t = fs.readFileSync(OUT, 'binary');
    expect(t).toContain('/DPartRoot');
    expect(t).toContain('/DParts');
    expect(t).toContain('/DMeta');
    expect(t).toContain('Introduction');
    expect(t).toContain('Appendix');
  });
});
