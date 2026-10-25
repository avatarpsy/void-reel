/**
 * WHAT THE 25 OCT 2026 EBOOK EXPORT GOT WRONG, READ BACK OUT OF THE PDF.
 *
 * The founder's ebook came out of the board with every link blue, underlined
 * and dead, a bold rupee printed as an empty box that pushed the next word into
 * its space, and a heading left at the foot of a page with its chart on the next.
 * Each of these is asserted on the PDF OBJECTS of a real render — re-opened with
 * pdf-lib — because each one passed every earlier test: the text was in the
 * right place, the colour was right, the count of dropped glyphs was zero.
 *
 * Real fonts are served from node_modules (the same trick as pdf-fonts.test.ts),
 * so the path under test is the browser's: fetch a subset, embed it, subset it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString,
} from 'pdf-lib';

/**
 * The one stand-in: pictures. In a browser they come through the board's media
 * proxy and a canvas; here a chart is a flat PNG of a known size, which is all
 * pagination needs to know about it.
 */
function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB, no alpha — exports carry no transparency
  const row = Buffer.alloc(1 + width * 3, 0x60);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return new Uint8Array(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

vi.mock('./images', () => ({
  loadImages: async (blocks: Array<{ kind: string; url?: string }>) => {
    const out = new Map<string, unknown>();
    for (const b of blocks) {
      if (b.kind === 'image' && b.url) out.set(b.url, { bytes: png(400, 300), png: true, width: 400, height: 300 });
    }
    return out;
  },
}));

const { renderDocument } = await import('./index');
const { loadDocumentFonts } = await import('./fonts');

const ROOT = 'G:/Projects/Voidspace-Root/openreel-video/node_modules/.pnpm';
const FONT_DIRS = [
  `${ROOT}/@fontsource+noto-serif@5.3.0/node_modules/@fontsource/noto-serif/files`,
  `${ROOT}/@fontsource+noto-sans@5.3.0/node_modules/@fontsource/noto-sans/files`,
];
const realFetch = globalThis.fetch;
let served = 0;

function serveFonts(): void {
  globalThis.fetch = (async (input: any) => {
    const name = String(input?.url ?? input).split(/[\\/?#]/).filter(Boolean).pop() ?? '';
    for (const dir of FONT_DIRS) {
      const path = `${dir}/${name}`;
      if (existsSync(path)) {
        served += 1;
        return new Response(readFileSync(path), { status: 200 });
      }
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

const NL = String.fromCharCode(10);
const FILLER = 'This is ordinary prose, long enough to wrap across the measure of the page so that the document has a body to it, the way a real chapter does.';

const SOURCE = [
  '# Export check',
  '',
  'A link to [the workshop](https://voidspace.ai/workshop?utm_source=ebook&utm_medium=email) inside a sentence.',
  '',
  '[92 million]{size=40 color=#e11d74}',
  '',
  'jobs expected to be displaced worldwide by 2030.',
  '',
  '**₹99, or $2.**',
  '',
  'In regular weight: ₹1,200 and €5.',
  '',
  'This sentence carries [a link whose words run long enough that the line has to wrap it onto the next line and then onto another](https://example.com/wrapped) so it needs two rectangles.',
  '',
  '| Item | Where |',
  '| --- | --- |',
  '| Workshop | [voidspace.ai/workshop](https://voidspace.ai/workshop) |',
  '',
  'Jump to [the price section](#the-price), or write to [us](mailto:hello@voidspace.ai).',
  '',
  'A sourced claim.[^1]',
  '',
  '[^1]: See [the WEF report](https://www.weforum.org/publications/the-future-of-jobs-report-2025/).',
  '',
  '## The price',
  '',
  FILLER,
].join(NL);

let pdf: PDFDocument;
let bytes: Buffer;
let dropped = -1;

beforeAll(async () => {
  serveFonts();
  const out: any = await renderDocument({ markdown: SOURCE, title: 'Export check', typeface: 'sans' }, 'pdf');
  bytes = Buffer.from(await out.blob.arrayBuffer());
  dropped = out.droppedGlyphs;
  pdf = await PDFDocument.load(bytes);
  const dir = process.env.VS_DOC_OUT;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/export-check.pdf`, bytes);
  }
}, 180_000);

afterAll(() => { globalThis.fetch = realFetch; });

/* ── reading links back out ─────────────────────────────────────────────── */

interface Link { page: number; rect: number[]; uri?: string; destPage?: number }

function pageIndexOf(doc: PDFDocument, ref: unknown): number {
  return doc.getPages().findIndex((p) => p.ref === ref || (ref instanceof PDFRef && p.ref.toString() === ref.toString()));
}

function text(obj: unknown): string {
  if (obj instanceof PDFHexString || obj instanceof PDFString) return obj.decodeText();
  return String(obj ?? '');
}

function linksOf(doc: PDFDocument): Link[] {
  const out: Link[] = [];
  doc.getPages().forEach((page, index) => {
    const annots = page.node.Annots();
    if (!annots) return;
    for (let i = 0; i < annots.size(); i++) {
      const a = annots.lookup(i, PDFDict);
      if (a.lookup(PDFName.of('Subtype'))?.toString() !== '/Link') continue;
      const rect = (a.lookup(PDFName.of('Rect'), PDFArray)).asArray().map((n) => Number(n.toString()));
      const action = a.lookup(PDFName.of('A'));
      const dest = a.lookup(PDFName.of('Dest'));
      const link: Link = { page: index, rect };
      if (action instanceof PDFDict) link.uri = text(action.lookup(PDFName.of('URI')));
      if (dest instanceof PDFArray) link.destPage = pageIndexOf(doc, dest.get(0));
      out.push(link);
    }
  });
  return out;
}

describe('links in an exported PDF', () => {
  it('really used the embedded fonts', () => {
    expect(served, 'font files served').toBeGreaterThan(0);
  });

  it('are link annotations, not just blue text', () => {
    const uris = linksOf(pdf).map((l) => l.uri).filter(Boolean);
    expect(uris).toContain('https://voidspace.ai/workshop?utm_source=ebook&utm_medium=email');
    expect(uris).toContain('mailto:hello@voidspace.ai');
  });

  it('cover a link inside a table cell', () => {
    const plain = linksOf(pdf).filter((l) => l.uri === 'https://voidspace.ai/workshop');
    expect(plain.length).toBe(1);
    const [x1, y1, x2, y2] = plain[0]!.rect;
    expect(x2! - x1!).toBeGreaterThan(40); // the words, not a sliver
    expect(y2! - y1!).toBeGreaterThan(8);
  });

  it('give a wrapped link one rectangle per line', () => {
    const wrapped = linksOf(pdf).filter((l) => l.uri === 'https://example.com/wrapped');
    expect(wrapped.length).toBeGreaterThanOrEqual(2);
    const tops = new Set(wrapped.map((l) => Math.round(l.rect[3]!)));
    expect(tops.size).toBe(wrapped.length);
  });

  it('reach a citation in a footnote', () => {
    const uris = linksOf(pdf).map((l) => l.uri);
    expect(uris).toContain('https://www.weforum.org/publications/the-future-of-jobs-report-2025/');
  });

  it('jump to a heading by its #anchor', () => {
    const jump = linksOf(pdf).find((l) => l.destPage !== undefined && !l.uri);
    expect(jump, 'an internal link').toBeTruthy();
    expect(jump!.destPage).toBeGreaterThanOrEqual(0);
  });

  it('carry a bookmark for each section', () => {
    const outlines = pdf.catalog.lookup(PDFName.of('Outlines'));
    expect(outlines).toBeInstanceOf(PDFDict);
    const first = (outlines as PDFDict).lookup(PDFName.of('First'), PDFDict);
    expect(text(first.lookup(PDFName.of('Title')))).toBe('The price');
  });
});

describe('the rupee', () => {
  it('is set in every weight, so nothing is dropped and nothing is a box', () => {
    expect(dropped).toBe(0);
  });

  it('comes from a face whose own cmap has it, in bold as well as regular', async () => {
    serveFonts();
    for (const serif of [false, true]) {
      const doc = await PDFDocument.create();
      const fonts = await loadDocumentFonts(doc, serif, '₹99 **₹99**');
      for (const style of ['regular', 'bold', 'italic', 'boldItalic'] as const) {
        const font = fonts.pick(style, 0x20b9);
        expect(font, `${serif ? 'serif' : 'sans'} ${style}`).toBeTruthy();
        expect(font!.getCharacterSet()).toContain(0x20b9);
        expect(font!.name, `${style} must not borrow another weight`).toMatch(
          style === 'regular' ? /Regular/ : style === 'bold' ? /-Bold$/ : style === 'italic' ? /-Italic$/ : /BoldItalic/,
        );
      }
    }
  }, 120_000);

  it('is REPORTED, not boxed, when no face that has it could load', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as typeof fetch;
    const out: any = await renderDocument({ markdown: '**₹99, or $2.**' }, 'pdf');
    expect(out.droppedGlyphs).toBe(1);
    serveFonts();
  }, 60_000);
});

describe('keep with next', () => {
  /**
   * Push a heading down the first page a line at a time, and wherever it
   * lands, its chart must be on the same page — the heading may move, it may
   * never be left behind.
   */
  it('never parts a heading from the picture under it', async () => {
    for (let n = 6; n <= 16; n++) {
      const md = [
        '# Report', '',
        ...Array.from({ length: n }, () => `${FILLER}${NL}`),
        '## The chart', '',
        '![](https://example.com/chart.png)', '',
        FILLER,
      ].join(NL);
      const out: any = await renderDocument({ markdown: md }, 'pdf');
      const doc = await PDFDocument.load(new Uint8Array(await out.blob.arrayBuffer()));
      const outlines = doc.catalog.lookup(PDFName.of('Outlines'), PDFDict);
      const mark = outlines.lookup(PDFName.of('First'), PDFDict);
      const headingPage = pageIndexOf(doc, mark.lookup(PDFName.of('Dest'), PDFArray).get(0));
      const imagePage = doc.getPages().findIndex((p) => {
        const xo = p.node.Resources()?.lookup(PDFName.of('XObject'));
        return xo instanceof PDFDict && xo.keys().length > 0;
      });
      expect(imagePage, `n=${n}`).toBe(headingPage);
    }
  }, 300_000);
});

describe('the file', () => {
  /**
   * Exports are kept free of transparency on purpose: iOS renders a PDF with
   * soft masks or constant alpha badly. Links and bookmarks must not bring any.
   */
  it('has no transparency in it', () => {
    const raw = bytes.toString('latin1');
    const bodies: string[] = [raw];
    let i = 0;
    while (true) {
      const s = raw.indexOf('stream', i);
      if (s < 0) break;
      let start = s + 6;
      if (bytes[start] === 13) start++;
      if (bytes[start] === 10) start++;
      const e = raw.indexOf('endstream', start);
      if (e < 0) break;
      try { bodies.push(inflateSync(bytes.subarray(start, e)).toString('latin1')); } catch { /* raw */ }
      i = e + 9;
    }
    const all = bodies.join('\n');
    expect(all).not.toMatch(/\/SMask\b/);
    expect(all).not.toMatch(/\/S\s*\/Transparency/);
    expect(all).not.toMatch(/\/(CA|ca)\s+0?\.\d/);
  });
});
