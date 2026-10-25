/**
 * A real PDF, typeset in the browser.
 *
 * ── WHY A LAYOUT ENGINE AND NOT THE PRINT DIALOG ────────────────────────────
 * `window.print()` produces a beautiful PDF and produces it only when a person
 * is sitting in front of the window and finishes the job themselves. Nothing is
 * saved, nothing has a URL, and an agent asked for "the PDF" has nothing to
 * hand back. So this lays the document out properly: real font metrics, real
 * line breaking, real pagination, page numbers, widow control.
 *
 * `pdf-lib` is ~400KB and dynamically imported, so it costs nothing until
 * somebody exports.
 *
 * ── THE ONE THING THIS CANNOT DO ────────────────────────────────────────────
 * The standard PDF fonts encode WinAnsi and nothing else, so Japanese, Arabic,
 * Devanagari and emoji have no glyphs. Rather than crash — which is what
 * pdf-lib does if you hand it such a character — arrows and ticks are
 * transliterated, the rest are dropped, and the COUNT is returned so the caller
 * can tell the user exactly what was lost and offer Word, which has no such
 * limit because the reader's machine resolves the fonts.
 */
import type { PDFFont, PDFImage, PDFPage } from 'pdf-lib';

import type { Block, DocAlign, DocSpec, Inline } from './blocks';
import { headingNumbers, parseMarkdown, wantsNumbering } from './blocks';
import { loadImages } from './images';
import { loadDocumentFonts, type Style } from './fonts';

const PAGE = {
  a4: { w: 595.28, h: 841.89 },
  letter: { w: 612, h: 792 },
};
/** The default page margin, in points. `DocSpec.margin` overrides it per document. */
const DEFAULT_MARGIN = 72; // 1 inch
const FOOTER_GAP = 36;
const BODY_SIZE = 11;
/**
 * Single spacing, as a multiple of the font size. 1.42 rather than 1.2 because
 * a document is read at arm's length on paper, not on a screen.
 */
const LEADING = 1.42;

/**
 * What `lineSpacing` means in points-per-point. A spec asking for 2 means
 * DOUBLE the single-spaced leading, which is what a university or a court
 * means by double-spaced — not twice the font size.
 */
function leadingFor(spec: DocSpec): number {
  const asked = Number(spec.lineSpacing);
  if (!Number.isFinite(asked) || asked <= 0) return LEADING;
  return LEADING * Math.min(3, Math.max(0.8, asked));
}
const H_SIZE = [20, 15.5, 13, 11.5];

/**
 * How deep a contents page goes.
 *
 * Three levels is what a report or a contract lists. Listing every h4 as
 * well produces a contents page longer than the section it describes,
 * which is the commonest way one stops being useful.
 */
const TOC_DEPTH = 3;

/** A heading's words, with no marks — what a contents line reads as. */
function plain(runs: Inline[]): string {
  return runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
}
const H_BEFORE = [0, 20, 16, 14];
const H_AFTER = [10, 8, 6, 5];

/** cp1252's additions above Latin-1 — curly quotes, dashes, the ellipsis. */
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'.split(''));
const TRANSLIT: Record<string, string> = {
  '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '⇐': '<=',
  '≥': '>=', '≤': '<=', '≈': '~', '≠': '!=', '−': '-',
  '✓': 'v', '✔': 'v', '✗': 'x', '✘': 'x', '★': '*', '☆': '*',
  '·': '-', '‹': '<', '›': '>', '‑': '-', '‒': '-',
  ' ': ' ', ' ': ' ', ' ': ' ', '​': '', '‍': '', '️': '',
};

/**
 * EXPORTED: the screenplay renderer sets the same standard fonts and needs the
 * same protection. Two copies of a transliteration table is two answers to
 * "what happens to an arrow".
 */
export function winAnsi(s: string, dropped: { n: number }): string {
  let out = '';
  for (const ch of String(s ?? '')) {
    const code = ch.codePointAt(0)!;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || CP1252_EXTRA.has(ch)) {
      out += ch;
    } else if (TRANSLIT[ch] !== undefined) {
      out += TRANSLIT[ch];
    } else if (ch === '\t') {
      out += '    ';
    } else if (ch === '\n') {
      // A HARD break, which the line splitter downstream consumes. Dropping it
      // here deleted every <br> in the document AND counted each as an
      // unrepresentable glyph, so the user was told they had lost characters
      // they had not lost.
      out += ch;
    } else {
      dropped.n++;
    }
  }
  return out;
}

/**
 * ── THE SHAPE `layout` NEEDS, WHICHEVER FONTS BACK IT ────────────────────────
 *
 * Kept as an interface rather than the concrete `DocumentFonts` so the line
 * breaker can still be driven by the tests with five plain standard fonts. The
 * thing under test is where the line breaks, not which file the glyph came from.
 */
export interface Fonts {
  pick(style: Style, codePoint: number): PDFFont | null;
  base(style: Style): PDFFont;
}

/** The five standard faces, wrapped in the interface above. */
export function fixedFonts(faces: Record<Style, PDFFont>): Fonts {
  return { pick: (style) => faces[style] ?? faces.regular, base: (style) => faces[style] ?? faces.regular };
}

function styleFor(r: Inline): Style {
  if (r.code) return 'mono';
  if (r.bold && r.italic) return 'boldItalic';
  if (r.bold) return 'bold';
  if (r.italic) return 'italic';
  return 'regular';
}

/**
 * Cut a run into stretches that share ONE font.
 *
 * A PDF text operation draws with a single font, so text mixing scripts — a
 * Hindi name in an English sentence — has to be split before it can be set. A
 * character no loaded face can set is transliterated if there is an obvious
 * ASCII stand-in and counted as dropped otherwise, which is the same contract
 * `winAnsi` had and the only part of it worth keeping.
 */
function shapeRun(
  text: string,
  style: Style,
  fonts: Fonts,
  dropped: { n: number },
): Array<{ text: string; font: PDFFont }> {
  const out: Array<{ text: string; font: PDFFont }> = [];
  const fallback = fonts.base(style);
  const push = (ch: string, font: PDFFont) => {
    const last = out[out.length - 1];
    if (last && last.font === font) last.text += ch;
    else out.push({ text: ch, font });
  };

  for (const ch of String(text ?? '')) {
    // A hard break is structure, not a glyph: it must survive to the splitter
    // below and must never be counted as an unrepresentable character.
    if (ch === '\n') { push(ch, fallback); continue; }
    if (ch === '\t') { push('    ', fallback); continue; }
    const cp = ch.codePointAt(0)!;
    const font = fonts.pick(style, cp);
    if (font) { push(ch, font); continue; }
    const stand = TRANSLIT[ch];
    if (stand !== undefined) {
      for (const c of stand) push(c, fonts.pick(style, c.codePointAt(0)!) ?? fallback);
      continue;
    }
    dropped.n++;
  }
  return out;
}

/**
 * One stretch of text, measured, with the size it was measured AT.
 *
 * The size is per piece rather than per block because a run may override it
 * (`[BIG]{size=28}`), and a width measured at one size and drawn at another is
 * the classic way text ends up overlapping the words after it.
 */
export interface Piece { text: string; font: PDFFont; width: number; size: number; run: Inline }

/**
 * A footnote mark is set small and raised — the superscript every typesetter
 * has used for it. Relative to the surrounding text rather than a fixed size,
 * so a mark in a heading grows with the heading instead of shrinking to
 * nothing beside it.
 */
const SUP_SCALE = 0.72;
/** How far above the baseline the mark sits, as a fraction of ITS OWN size. */
const SUP_RISE = 0.42;

/** The size a run is set at: its own if it asked, else the block's. */
function sizeOf(run: Inline, blockSize: number): number {
  const own = Number(run.size);
  const base = Number.isFinite(own) && own > 0 ? own : blockSize;
  return run.footnote ? base * SUP_SCALE : base;
}

/**
 * The tallest piece on a line — what its leading must be based on.
 *
 * A 28pt word inside 11pt prose needs the line to grow, or it overprints the
 * line above. Empty lines fall back to the block's size.
 */
export function lineSize(line: Piece[], blockSize: number): number {
  return line.reduce((n, piece) => Math.max(n, piece.size), 0) || blockSize;
}

/**
 * Greedy line breaking ACROSS runs, so one line can change font part-way —
 * which is the whole point of inline bold. Measured with real font metrics
 * rather than an average character width, which is what puts the right edge
 * where it belongs instead of overflowing on a line full of capitals.
 */
/**
 * EXPORTED FOR TESTS. It is the piece of this file with a history of being
 * subtly wrong in ways only a rendered page shows — a dropped space between
 * runs, a line that does not break — and testing it directly is far cheaper
 * than parsing a PDF back to find out.
 */
export function layout(
  runs: Inline[], f: Fonts, blockSize: number, maxWidth: number, dropped: { n: number },
): Piece[][] {
  const lines: Piece[][] = [];
  let line: Piece[] = [];
  let width = 0;
  const flush = () => { lines.push(line); line = []; width = 0; };

  // One pass per run becomes one pass per SAME-FONT stretch of that run, so a
  // sentence that changes script mid-way is set rather than half-dropped.
  const shaped = runs.flatMap((run) =>
    shapeRun(run.text, styleFor(run), f, dropped).map((part) => ({ ...part, run })));

  for (const { run, font, text } of shaped) {
    const size = sizeOf(run, blockSize);
    // Compared by VALUE once, so a paragraph whose two lines happened to be
    // identical would not have broken between them. The index is what it meant.
    const segments = text.split('\n');
    segments.forEach((segment, si) => {
      if (si > 0) flush(); // an explicit <br> — the only newline `winAnsi` keeps
      /**
       * ── A RUN THAT BEGINS WITH A SPACE ────────────────────────────────────
       *
       * Trailing space stays attached to its word, which keeps words apart
       * within a run. It does NOT cover the space BEFORE one: markdown like
       * `The **positioning** is that…` arrives as three runs — "The ",
       * "positioning", " is that…" — and `\S+\s*` cannot match from a leading
       * space, so that third run's space was dropped and the PDF read
       * "positioningis". Word was unaffected, which is why only a rendered
       * page showed it.
       *
       * The space belongs to the END of the previous piece, in that piece's
       * own font — so it is moved there, width and all. At the start of a line
       * there is nothing to attach it to and dropping it is correct.
       */
      const lead = segment.match(/^[^\S\n]+/)?.[0];
      if (lead && line.length) {
        const prev = line[line.length - 1]!;
        const extra = prev.font.widthOfTextAtSize(lead, prev.size);
        prev.text += lead;
        prev.width += extra;
        width += extra;
      }
      const words = segment.match(/\S+\s*/g) || [];
      for (const word of words) {
        const w = font.widthOfTextAtSize(word, size);
        if (width > 0 && width + font.widthOfTextAtSize(word.trimEnd(), size) > maxWidth) flush();
        if (w > maxWidth && width === 0) {
          // One unbreakable token wider than the column — a raw URL. Break it
          // by character rather than letting it run off the page.
          let chunk = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, size) > maxWidth && chunk) {
              line.push({ text: chunk, font, width: font.widthOfTextAtSize(chunk, size), size, run });
              flush();
              chunk = ch;
            } else chunk += ch;
          }
          if (chunk) {
            line.push({ text: chunk, font, width: font.widthOfTextAtSize(chunk, size), size, run });
            width += font.widthOfTextAtSize(chunk, size);
          }
          continue;
        }
        line.push({ text: word, font, width: w, size, run });
        width += w;
      }
    });
  }
  if (line.length) lines.push(line);
  return lines.length ? lines : [[]];
}

export interface PdfResult { blob: Blob; pages: number; droppedGlyphs: number }

/**
 * ══════════════════════════════════════════════════════════════════════
 * A LINK IS AN ANNOTATION, NOT A COLOUR
 * ══════════════════════════════════════════════════════════════════════
 *
 * Blue and underlined is how a link LOOKS. What makes it open is a `/Link`
 * annotation over the words, with a URI action — and until 25 Oct 2026 this
 * file drew the look and nothing else, so every exported link was dead.
 *
 * Only targets a reader will actually follow are linked: web, mail and phone,
 * plus `#heading` jumps inside the document. A bare `voidspace.ai/x` gets
 * `https://`, because that is what the author meant and what every browser
 * does with it. Anything else — `javascript:`, a relative path into a site
 * this file is not on — stays styled text, which is better than a link that
 * does something nobody intended.
 */
export type LinkTarget = { uri: string } | { anchor: string } | null;

export function linkTarget(raw: string | undefined): LinkTarget {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    let name = s.slice(1);
    try { name = decodeURIComponent(name); } catch { /* keep it as written */ }
    return name ? { anchor: headingSlug(name) } : null;
  }
  let uri = '';
  if (/^(https?:\/\/|mailto:|tel:)/i.test(s)) uri = s;
  else if (/^www\./i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(?=[/?#:]|$)/i.test(s)) uri = `https://${s}`;
  else return null;
  /**
   * The URI in a PDF is a BYTE string, and a reader that meets a raw "₹" or
   * space in it opens something else. `URL` percent-encodes the path and
   * punycodes the host, which is exactly the ASCII form a browser would send.
   */
  try { uri = new URL(uri).href; } catch { uri = encodeURI(uri); }
  return /^[\x21-\x7e]+$/.test(uri) ? { uri } : null;
}

/**
 * A heading's anchor, the way GitHub and every markdown renderer spell it:
 * lower case, punctuation gone, spaces to hyphens. So `[see below](#the-price)`
 * written for the web reaches the same heading in the PDF.
 */
export function headingSlug(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** ASCII bytes as a PDF hex string, so no character in a URL needs escaping. */
function asciiHex(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) out += s.charCodeAt(i).toString(16).padStart(2, '0');
  return out;
}

/**
 * ══════════════════════════════════════════════════════════════════════
 * A CONTENTS PAGE NEEDS THE DOCUMENT TO ALREADY EXIST
 * ══════════════════════════════════════════════════════════════════════
 *
 * "Payment ............ 4" cannot be written until it is known that
 * Payment fell on page 4 — and where it falls depends on how long the
 * contents page is, which depends on how many headings there are. So the
 * document is set TWICE: once to find out, once for real.
 *
 * The two passes paginate identically because the contents page occupies
 * the same lines in both — the entries are known from the headings before
 * either pass, and only the NUMBERS are missing the first time. Getting
 * that wrong is the classic way a contents page ends up off by one.
 *
 * Only ever two passes, and only when the document asks for contents. A
 * 61-page document sets in ~540ms, so the honest cost is about a second
 * for the documents long enough to want one.
 */
export async function renderPdf(spec: DocSpec): Promise<PdfResult> {
  const wantsToc = parseMarkdown(spec.markdown, spec.title)
    .some((b) => b.kind === 'toc');
  if (!wantsToc) return renderPass(spec, null);
  const probe = await renderPass(spec, null);
  return renderPass(spec, probe.headingPages);
}

/** One setting of the document. `known` fills the contents page. */
async function renderPass(
  spec: DocSpec,
  known: Map<number, number> | null,
): Promise<PdfResult & { headingPages: Map<number, number> }> {
  const { PDFDocument, PDFHexString, PDFName, rgb } = await import('pdf-lib');

  const blocks = parseMarkdown(spec.markdown, spec.title);
  // One answer for both writers — see `wantsNumbering`.
  const numbered = wantsNumbering(spec, blocks);
  const images = await loadImages(blocks);
  const pdf = await PDFDocument.create();
  const serif = spec.typeface !== 'sans';
  /**
   * Real embedded faces, chosen from what the document actually says — see
   * fonts.ts. This is what lets a PDF carry a Hindi name, a rupee sign or a
   * Polish surname; the base-14 fonts it replaced could not, and dropped them.
   */
  const f = await loadDocumentFonts(pdf, serif, spec.markdown ?? '');
  const dropped = { n: 0 };
  /** Which page each heading landed on, by its order in the document. */
  const headingPages = new Map<number, number>();
  let headingIndex = 0;
  const sheet = PAGE[spec.pageSize === 'letter' ? 'letter' : 'a4'];
  // Landscape is the same sheet turned, which is what every word processor
  // means by it — not a different paper size.
  const size = spec.orientation === 'landscape'
    ? { w: sheet.h, h: sheet.w }
    : sheet;

  /**
   * Shadows the module default on purpose, so every measurement below — the
   * column, the floor, the image box, the page number — moves together. A
   * margin that only some of them honoured would be worse than none.
   */
  const MARGIN = typeof spec.margin === 'number'
    ? Math.max(18, Math.min(216, spec.margin))
    : spec.margin === 'narrow' ? 36 : spec.margin === 'wide' ? 108 : DEFAULT_MARGIN;

  const colWidth = size.w - MARGIN * 2;
  const hasHeader = !!String(spec.header ?? '').trim();
  // A running header needs room above the text, and a footer line needs room
  // below the page number that was already there.
  const topOffset = hasHeader ? 18 : 0;
  const floor = MARGIN + FOOTER_GAP;

  let page: PDFPage = pdf.addPage([size.w, size.h]);
  let y = size.h - MARGIN - topOffset;
  /** Where a fresh page's first line starts. Nothing above this has been drawn. */
  const pageTop = () => size.h - MARGIN - topOffset;
  /** True while nothing has been set on the current page yet. */
  const atPageTop = () => y >= pageTop() - 0.5;
  /** The tallest thing that can ever fit: a whole empty page of body. */
  const pageBody = () => pageTop() - floor;

  /**
   * ── EVERY CLICKABLE RECTANGLE, COLLECTED WHILE THE TEXT IS SET ──────────
   *
   * Turned into annotations once the document is finished, because a jump
   * to a heading needs to know where that heading landed — which, for a
   * contents page, is AFTER the line linking to it has been drawn.
   */
  const linkHits: Array<{
    page: PDFPage; target: LinkTarget | { heading: number };
    baseline: number; x1: number; x2: number; y1: number; y2: number; end: number;
  }> = [];
  /** Each heading's page and the top of its first line, by document order. */
  const headingDest = new Map<number, { page: PDFPage; top: number }>();
  /** `#slug` → heading index; the first heading with a name wins, like HTML. */
  const anchors = new Map<string, number>();

  /**
   * Record that a stretch of text links somewhere.
   *
   * Pieces of one link that sit side by side on one line — a bold word inside
   * it, a change of font for a rupee sign — become ONE rectangle rather than
   * a row of touching ones, which is what a reader's hover and a screen
   * reader both expect. A link that wraps gets one rectangle per line.
   */
  const markLink = (
    target: LinkTarget | { heading: number }, x: number, baseline: number,
    width: number, visible: number, fs: number,
  ) => {
    if (!target) return;
    const y1 = baseline - fs * 0.3;
    const y2 = baseline + fs * 0.95;
    const last = linkHits[linkHits.length - 1];
    const same = last && last.page === page && Math.abs(last.baseline - baseline) < 0.01
      && Math.abs(last.end - x) < 0.5 && JSON.stringify(last.target) === JSON.stringify(target);
    if (same) {
      last.x2 = x + visible;
      last.end = x + width;
      last.y1 = Math.min(last.y1, y1);
      last.y2 = Math.max(last.y2, y2);
      return;
    }
    if (visible <= 0) return;
    linkHits.push({ page, target, baseline, x1: x, x2: x + visible, y1, y2, end: x + width });
  };

  /** How wide a piece is without its trailing space — the part a link covers. */
  const visibleWidth = (piece: Piece, drawnWidth: number) => {
    const trail = piece.text.match(/\s+$/)?.[0];
    if (!trail) return drawnWidth;
    return Math.max(0, drawnWidth - piece.font.widthOfTextAtSize(trail, piece.size));
  };

  /**
   * Images are embedded ONCE per URL and measured before they are drawn, so
   * keep-with-next can ask how tall the picture after a heading will be. A
   * logo repeated in a header block is then one image object, not ten.
   */
  const embeddedImages = new Map<string, PDFImage | null>();
  const imageBox = async (b: Extract<Block, { kind: 'image' }>) => {
    const img = images.get(b.url);
    if (!img) return null;
    let embedded = embeddedImages.get(b.url);
    if (embedded === undefined) {
      try {
        embedded = img.png ? await pdf.embedPng(img.bytes) : await pdf.embedJpg(img.bytes);
      } catch {
        embedded = null;
      }
      embeddedImages.set(b.url, embedded);
    }
    if (!embedded) return null;
    /**
     * AN EXPLICIT WIDTH WINS, capped to the column.
     *
     * Without one this fell back to the column width for everything,
     * which reads a 1024px logo as 1024 POINTS and draws it 450pt wide —
     * a letterhead mark the size of the page. See `imageHints`.
     */
    const target = b.width ? Math.min(b.width, colWidth) : Math.min(embedded.width, colWidth);
    const scale = target / Math.max(1, embedded.width);
    const w = embedded.width * scale;
    const h = embedded.height * scale;
    // A picture taller than the text column is shrunk to one page rather
    // than being cut in half.
    const fit = Math.min(1, (size.h - MARGIN - floor) / h);
    return { embedded, w: w * fit, h: h * fit };
  };

  const numbers = headingNumbers(blocks as Block[], numbered);

  /**
   * The contents entries, in document order.
   *
   * Read from the BLOCKS rather than from what has been drawn so far,
   * because the contents page comes before the headings it lists — on
   * both passes it has to know the whole shape up front, or the first pass
   * would reserve the wrong number of lines and the second would
   * repaginate.
   */
  const tocEntries = (all: Block[]) => {
    const out: Array<{ index: number; level: number; text: string }> = [];
    let i = 0;
    for (const block of all) {
      if (block.kind !== 'heading') continue;
      const index = i;
      i += 1;
      // The title of the document is not an entry in its own contents.
      if (index === 0 && block.level === 1) continue;
      if (block.level > TOC_DEPTH) continue;
      // The SAME number the body will print — see `headingNumbers`.
      const label = numbers.get(index)?.number;
      out.push({
        index,
        level: block.level,
        text: `${label ? `${label} ` : ''}${plain(block.runs)}`,
      });
    }
    return out;
  };

  /**
   * ══════════════════════════════════════════════════════════════════════
   * FOOTNOTES — THE ONE THING THAT READS BACKWARDS
   * ══════════════════════════════════════════════════════════════════════
   *
   * Every other block is set top-down: take the space, move the pen, carry
   * on. A footnote is the exception. Its mark is somewhere in the middle of
   * a page and its text belongs at the FOOT of that same page — so the room
   * for it has to be taken out of the page BEFORE the line carrying the mark
   * is set, at a moment when nothing yet knows the page will need it.
   *
   * That is the whole design, and it is why the floor moves:
   *
   *   floor ─────────────── fixed: margin plus the footer's own band
   *   floor + notesHeight ─ where the BODY actually stops, today
   *
   * `notesHeight` grows as marks are read and resets when the page turns.
   * Get it wrong in the cheap direction — reserve after drawing — and the
   * note lands on the following page, pointing back at a mark the reader has
   * already passed, which is the classic broken footnote.
   *
   * Word does none of this: it is told the words and reserves the space
   * itself. `docx.ts` is four lines for the same feature.
   */
  const NOTE_SIZE = 8.5;
  const NOTE_LEADING = 1.28;
  /** Air above the separator rule, and between the rule and the first note. */
  const NOTE_RULE_GAP = 10;
  const NOTE_TEXT_GAP = 6;
  /** Between one note and the next. */
  const NOTE_GAP = 3;
  /** The mark hangs in this much space to the left of the note's own text. */
  const NOTE_INDENT = 13;
  /** The rule and its air — taken once, by the first note on a page. */
  const NOTE_CHROME = NOTE_RULE_GAP + NOTE_TEXT_GAP + 1;

  let notes: Array<{ mark: string; lines: Piece[][] }> = [];
  let notesHeight = 0;
  /**
   * Which marks have already been accounted for. By run IDENTITY, because
   * `shapeRun` can cut one run into several pieces and two notes reading the
   * same words are still two notes.
   */
  const counted = new Set<Inline>();

  const newPage = () => {
    flushNotes();
    page = pdf.addPage([size.w, size.h]);
    y = size.h - MARGIN - topOffset;
  };
  /**
   * Where the body stops. NOT `floor`: the notes taken on this page already
   * own the bottom of it. Every page-break test in this file goes through
   * here, so one page cannot forget what another remembered.
   */
  const bodyFloor = () => floor + notesHeight;
  /** Reserve vertical space, starting a page when this block will not fit. */
  const need = (h: number) => { if (y - h < bodyFloor()) newPage(); };

  const leading = leadingFor(spec);
  const ink = rgb(0.09, 0.09, 0.10);
  const muted = rgb(0.42, 0.42, 0.44);
  const hair = rgb(0.82, 0.82, 0.84);
  const linkBlue = rgb(0.13, 0.36, 0.72);

  /** `#rrggbb` → a pdf-lib colour. Anything else keeps the block's ink. */
  const inkOf = (hex: string | undefined, fallback: typeof ink) => {
    const m = /^#([0-9a-f]{6})$/i.exec(String(hex ?? ''));
    if (!m) return fallback;
    const n = parseInt(m[1]!, 16);
    return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
  };

  /**
   * A heading, a caption or a table cell is RANGED, never justified.
   *
   * Justification needs a paragraph's worth of lines to spread slack
   * across. On three words it pulls them to opposite ends of the column,
   * which is the most recognisable sign of a machine setting type badly.
   */
  const ranged = (a?: DocAlign): DocAlign => (a === 'justify' ? 'left' : a ?? 'left');

  /**
   * What this line's new footnotes would cost at the foot of the page.
   *
   * MEASURED, NOT ESTIMATED — the note is set through the same `layout` that
   * will draw it, at the same size and measure, so the number of lines is the
   * number of lines. Nothing is marked as counted here: the caller may yet
   * turn the page, and the note has to follow its mark.
   */
  const noteCost = (line: Piece[]) => {
    const add: Array<{ mark: string; lines: Piece[][] }> = [];
    let height = 0;
    for (const piece of line) {
      const run = piece.run;
      if (!run.footnote || counted.has(run)) continue;
      const lines = layout(run.footnote, f, NOTE_SIZE, colWidth - NOTE_INDENT, dropped);
      add.push({ mark: String(run.text ?? ''), lines });
      height += lines.length * NOTE_SIZE * NOTE_LEADING + NOTE_GAP;
    }
    return { add, height, chrome: add.length && !notes.length ? NOTE_CHROME : 0 };
  };

  /**
   * Hand the measured notes to whichever page we ended up on.
   *
   * Called AFTER `need`, deliberately: if the line moved to a new page the
   * notes must move with it, and the rule's own height is re-decided there —
   * a fresh page has always taken it, a page that already had notes never
   * takes it twice.
   */
  const holdNotes = (add: Array<{ mark: string; lines: Piece[][] }>, runs: Inline[]) => {
    if (!add.length) return;
    if (!notes.length) notesHeight += NOTE_CHROME;
    for (const note of add) {
      notes.push(note);
      notesHeight += note.lines.length * NOTE_SIZE * NOTE_LEADING + NOTE_GAP;
    }
    for (const run of runs) counted.add(run);
  };

  /**
   * Set the page's notes along its bottom edge, above the footer band.
   *
   * Runs on the page being LEFT, from inside `newPage`, and once more after
   * the last block — a document whose final page carries a note has no page
   * turn left to trigger it, which is the way this feature quietly loses its
   * last note.
   */
  function flushNotes() {
    if (!notes.length) return;
    const pending = notes;
    const height = notesHeight;
    notes = [];
    notesHeight = 0;

    let ny = floor + height - NOTE_RULE_GAP;
    // The short rule Word draws above its notes — about two inches, not the
    // full measure, which would read as a section break instead.
    page.drawLine({
      start: { x: MARGIN, y: ny }, end: { x: MARGIN + Math.min(colWidth, 144), y: ny },
      thickness: 0.6, color: hair,
    });
    ny -= NOTE_TEXT_GAP;
    for (const note of pending) {
      note.lines.forEach((line, i) => {
        const baseline = ny - NOTE_SIZE;
        if (i === 0 && note.mark) {
          page.drawText(note.mark, {
            x: MARGIN, y: baseline + NOTE_SIZE * SUP_RISE * 0.55,
            size: NOTE_SIZE * SUP_SCALE, font: f.base('regular'), color: muted,
          });
        }
        let x = MARGIN + NOTE_INDENT;
        line.forEach((piece, pieceIndex) => {
          // A citation's URL is the commonest link in a document, and it
          // lives here, at the foot of the page.
          const target = linkTarget(piece.run.link);
          const color = target ? linkBlue : inkOf(piece.run.color, muted);
          page.drawText(piece.text, { x, y: baseline, size: piece.size, font: piece.font, color });
          if (target) {
            const continues = line[pieceIndex + 1]?.run.link === piece.run.link;
            const visible = continues ? piece.width : visibleWidth(piece, piece.width);
            page.drawLine({
              start: { x, y: baseline - piece.size * 0.13 },
              end: { x: x + visible, y: baseline - piece.size * 0.13 },
              thickness: Math.max(0.4, piece.size * 0.05), color,
            });
            markLink(target, x, baseline, piece.width, visible, piece.size);
          }
          x += piece.width;
        });
        ny -= NOTE_SIZE * NOTE_LEADING;
      });
      ny -= NOTE_GAP;
    }
  }

  /** How tall a set line is, at this document's leading. */
  const heightOfLine = (line: Piece[], fontSize: number) => lineSize(line, fontSize) * leading;

  /**
   * ── WIDOWS AND ORPHANS ──────────────────────────────────────────────────
   *
   * A paragraph's first line alone at the foot of a page (an orphan) or its
   * last line alone at the top of the next (a widow) is the second most
   * recognisable sign of a machine setting type, after a stranded heading.
   * Word prevents both by default, and so does this: never fewer than two
   * lines of a paragraph either side of a page turn. A paragraph of two or
   * three lines therefore never splits at all.
   *
   * `flow` is false for headings, captions and the like, which have their
   * own rule (keep-with-next) and would only be made worse by this one.
   */
  const keepLines = (lines: Piece[][], i: number, fontSize: number): number => {
    const n = lines.length;
    if (n < 2) return 0;
    const sum = (from: number, to: number) => {
      let h = 0;
      for (let k = from; k < to; k++) h += heightOfLine(lines[k]!, fontSize);
      return h;
    };
    // The opening lines: two of them, or all three of a three-line paragraph
    // (two here and one there would just move the problem to the end).
    if (i === 0) return sum(0, n <= 3 ? n : 2);
    // The closing lines: the last two travel together — but only when that
    // still leaves two behind, which the opening rule already guaranteed.
    if (n >= 4 && i === n - 2 && i >= 2) return sum(n - 2, n);
    return 0;
  };

  const drawLines = (
    lines: Piece[][], fontSize: number, indent: number, color = ink,
    firstPrefix?: { text: string; font: PDFFont },
    align: DocAlign = 'left',
    flow = false,
  ) => {
    lines.forEach((line, i) => {
      // The line's own height, not the block's: one big run has to push the
      // lines apart or it overprints the line above.
      const top = lineSize(line, fontSize);
      const lineH = top * leading;
      /**
       * The line AND the notes it brings with it, asked for together. Asking
       * for them separately is the bug this is written to avoid: the line
       * fits, the note does not, and the note is pushed to the next page.
       */
      const { add, height, chrome } = noteCost(line);
      const together = flow ? keepLines(lines, i, fontSize) : 0;
      if (together > lineH && together <= pageBody() && !atPageTop()
        && y - together - height - chrome < bodyFloor()) {
        newPage();
      }
      need(lineH + height + chrome);
      holdNotes(add, line.filter((p) => p.run.footnote).map((p) => p.run));
      /**
       * Centred and right text are set by offsetting the line's own start, so
       * every piece after it follows — the pieces already carry their measured
       * widths, which is what makes this exact rather than approximate.
       */
      const lineWidth = line.reduce((n, piece) => n + piece.width, 0);
      const slack = Math.max(0, colWidth - indent - lineWidth);
      /**
       * ── JUSTIFICATION ────────────────────────────────────────────────
       *
       * Both edges flush, by growing the spaces between words rather than
       * the gaps between letters — which is what a typesetter does and
       * what makes a contract or a report look set rather than typed.
       *
       * NEVER THE LAST LINE of a paragraph. Stretching four words across
       * a full column is the single most recognisable sign of a machine
       * doing this badly, so a final line is simply ranged left.
       *
       * A line with no spaces in it (one long word, a URL) is left alone
       * too: there is nothing to grow, and letter-spacing it would look
       * worse than the ragged edge it replaced.
       */
      const spaces = align === 'justify' && i < lines.length - 1
        ? line.reduce((n, piece) => n + (piece.text.match(/ /g)?.length ?? 0), 0)
        : 0;
      const perSpace = spaces > 0 ? slack / spaces : 0;
      const offset = align === 'center' ? slack / 2 : align === 'right' ? slack : 0;
      let x = MARGIN + indent + offset;
      if (i === 0 && firstPrefix) {
        const w = firstPrefix.font.widthOfTextAtSize(firstPrefix.text, fontSize);
        page.drawText(firstPrefix.text, {
          x: MARGIN + indent - w - 6, y: y - fontSize, size: fontSize, font: firstPrefix.font, color,
        });
      }
      line.forEach((piece, pieceIndex) => {
        const fs = piece.size;
        /**
         * How wide this piece ends up once its own spaces have grown. The
         * decorations below are drawn across THIS, not the measured width,
         * or a highlight would stop short of the words it is behind.
         */
        const grown = perSpace * (piece.text.match(/ /g)?.length ?? 0);
        const drawnWidth = piece.width + grown;
        const target = linkTarget(piece.run.link);
        /**
         * A link's underline runs under the spaces BETWEEN its words and
         * stops at its last letter — not under the space after it, which
         * reads as the link reaching into the next word.
         */
        const continues = !!target && line[pieceIndex + 1]?.run.link === piece.run.link;
        const visible = continues ? drawnWidth : visibleWidth(piece, drawnWidth);
        // Baselines sit on the LINE's baseline, so 11pt and 28pt on one line
        // rest on the same rule rather than each floating at its own height.
        // A footnote mark is the one thing deliberately lifted off it.
        const baseline = y - top + (piece.run.footnote ? fs * SUP_RISE : 0);
        /**
         * Highlight first, under everything: a rectangle from a little below
         * the baseline to a little above the cap height, which is where a
         * highlighter pen would actually leave ink.
         */
        if (piece.run.highlight) {
          page.drawRectangle({
            x: x - 0.5, y: baseline - fs * 0.22, width: drawnWidth + 1, height: fs * 1.06,
            color: inkOf(piece.run.highlight, hair),
          });
        }
        // An author's colour on a link wins — `[Buy](url){color=#e11d74}` is
        // a deliberate choice — and plain link blue is the default otherwise.
        const own = target
          ? (piece.run.color ? inkOf(piece.run.color, linkBlue) : linkBlue)
          : inkOf(piece.run.color, color);
        if (grown > 0) {
          // Word by word, so each space can be wider than the font says.
          let wx = x;
          const parts = piece.text.split(' ');
          parts.forEach((part, pi) => {
            if (part) {
              page.drawText(part, { x: wx, y: baseline, size: fs, font: piece.font, color: own });
              wx += piece.font.widthOfTextAtSize(part, fs);
            }
            if (pi < parts.length - 1) {
              wx += piece.font.widthOfTextAtSize(' ', fs) + perSpace;
            }
          });
        } else {
          page.drawText(piece.text, { x, y: baseline, size: fs, font: piece.font, color: own });
        }
        if (piece.run.strike) {
          page.drawLine({
            start: { x, y: baseline + fs * 0.28 }, end: { x: x + drawnWidth, y: baseline + fs * 0.28 },
            thickness: Math.max(0.5, fs * 0.055), color: own,
          });
        }
        if (piece.run.underline || target) {
          page.drawLine({
            start: { x, y: baseline - fs * 0.13 },
            end: { x: x + (piece.run.underline ? drawnWidth : visible), y: baseline - fs * 0.13 },
            thickness: Math.max(0.5, fs * 0.05), color: own,
          });
        }
        if (target) markLink(target, x, baseline, drawnWidth, visible, fs);
        x += drawnWidth;
      });
      y -= lineH;
    });
  };

  const all = blocks as Block[];
  /** Which heading (by document order) block `j` is, or would be next. */
  const headingOrdinal: number[] = [];
  {
    let h = 0;
    all.forEach((b, j) => {
      headingOrdinal[j] = h;
      if (b.kind === 'heading') h += 1;
    });
  }

  /**
   * MEASURING never counts dropped glyphs — the same text is counted when it
   * is set. Without this a heading measured for keep-with-next and then drawn
   * would report each missing character twice.
   */
  const scratch = () => ({ n: 0 });

  /** A heading, laid out exactly as it will be drawn — number and all. */
  const headingLines = (b: Extract<Block, { kind: 'heading' }>, ordinal: number, counter: { n: number }) => {
    const fs = H_SIZE[b.level - 1]!;
    /**
     * The clause number, when the document asked to be numbered.
     * Counted here rather than written into the text, so inserting a
     * section renumbers everything after it instead of nothing.
     */
    const label = numbers.get(ordinal)?.number ?? '';
    const runs = b.runs.map((r) => ({ ...r, bold: true }));
    return layout(label ? [{ text: `${label} `, bold: true }, ...runs] : runs, f, fs, colWidth, counter);
  };

  /** The height of the first lines a paragraph may not be parted from. */
  const openingHeight = (lines: Piece[][], fontSize: number) => {
    const take = lines.length <= 3 ? lines.length : 2;
    let h = 0;
    for (let k = 0; k < take; k++) h += heightOfLine(lines[k]!, fontSize);
    return h;
  };

  /** One table row's height, the way `drawRow` will measure it. */
  const TABLE_FS = 9.5;
  const TABLE_PAD = 6;
  const tableWidths = (b: Extract<Block, { kind: 'table' }>) => {
    const cols = Math.max(b.header.length, ...b.rows.map((r) => r.length), 1);
    /**
     * ── COLUMN WIDTHS ────────────────────────────────────────────────────
     *
     * Relative weights, normalised to the column width. A missing or short
     * `widths` is padded with 1s rather than rejected, so `cols: 3` on a
     * three-column table means "first one wide" and does not need the
     * author to spell out the two that are ordinary.
     */
    const weights = Array.from({ length: cols }, (_, i) => {
      const w = Number(b.widths?.[i]);
      return Number.isFinite(w) && w > 0 ? w : 1;
    });
    const total = weights.reduce((n, w) => n + w, 0);
    return weights.map((w) => (colWidth * w) / total);
  };
  const layRow = (cells: Inline[][], header: boolean, widths: number[], counter: { n: number }) =>
    widths.map((w, i) =>
      layout((cells[i] || []).map((r) => ({ ...r, bold: header || r.bold })), f, TABLE_FS,
        Math.max(12, w - TABLE_PAD * 2), counter));
  const rowHeight = (laid: Piece[][][]) => Math.max(...laid.map((l) => l.length)) * TABLE_FS * 1.4 + 8;

  /**
   * ══════════════════════════════════════════════════════════════════════
   * KEEP WITH NEXT — how tall the start of block `j` is
   * ══════════════════════════════════════════════════════════════════════
   *
   * A heading is a promise about what follows it, so it must never be the
   * last thing on a page. The old rule reserved "two lines of body" after
   * every heading, which is right when a paragraph follows and wrong for
   * everything else: a heading over a chart reserved 31pt, the chart did
   * not fit, and the heading sat alone at the foot of the page with its
   * chart on the next — the stranded heading the rule existed to prevent.
   *
   * So the start of the next block is MEASURED, whatever it is: the first
   * two lines of a paragraph, the whole of a picture and its caption, a
   * table's header with its first row, and for a heading followed by a
   * sub-heading, both of them and what follows the second.
   */
  const leadOf = async (j: number, depth = 0): Promise<number> => {
    const b = all[j];
    if (!b || depth > 3) return 0;
    switch (b.kind) {
      case 'heading': {
        const fs = H_SIZE[b.level - 1]!;
        const lines = headingLines(b, headingOrdinal[j]!, scratch());
        const own = H_BEFORE[b.level - 1]! + lines.reduce((n, l) => n + heightOfLine(l, fs), 0)
          + H_AFTER[b.level - 1]!;
        return own + await leadOf(j + 1, depth + 1);
      }
      case 'para':
        return openingHeight(layout(b.runs, f, BODY_SIZE, colWidth, scratch()), BODY_SIZE);
      case 'list':
        return openingHeight(
          layout(b.runs, f, BODY_SIZE, colWidth - (18 + b.level * 16), scratch()), BODY_SIZE);
      case 'quote':
        return openingHeight(layout(b.runs.map((r) => ({ ...r, italic: true })), f, BODY_SIZE,
          colWidth - 24, scratch()), BODY_SIZE);
      case 'image': {
        const box = await imageBox(b);
        const caption = b.alt
          ? layout([{ text: b.alt, italic: true }], f, 9, colWidth, scratch()).length * 9 * leading
          : 0;
        // The gap under a picture belongs to what follows it; only a caption
        // has to fit on the same page.
        return (box ? box.h : 0) + (caption ? 6 + caption : 0);
      }
      case 'table': {
        const widths = tableWidths(b);
        const head = b.header.length ? rowHeight(layRow(b.header, true, widths, scratch())) : 0;
        const first = b.rows[0] ? rowHeight(layRow(b.rows[0], false, widths, scratch())) : 0;
        return head + first;
      }
      case 'code':
        return 9.5 * 1.4 * Math.min(2, b.text.split('\n').length);
      case 'rule':
        return 22;
      default:
        return 0;
    }
  };

  /**
   * Start a new page now if `h` — this block's start and whatever it must
   * stay with — will not fit in what is left of this one.
   *
   * Never on an empty page (that would only make another empty page), and
   * never for something taller than a whole page: it cannot fit anywhere,
   * so moving it only leaves a gap behind it.
   */
  const keepTogether = (h: number) => {
    if (h > 0 && h <= pageBody() && !atPageTop() && y - h < bodyFloor()) newPage();
  };

  /**
   * A short paragraph that ends in a colon introduces what follows it —
   * "The top five:" over a list, "Here is how it works:" over a diagram —
   * and printed alone at the foot of a page it introduces nothing.
   */
  const introduces = (b: Block, next: Block | undefined) =>
    b.kind === 'para' && !!next
    && ['list', 'image', 'table', 'code', 'quote'].includes(next.kind)
    && /:\s*$/.test(plain(b.runs));

  for (let j = 0; j < all.length; j++) {
    const b = all[j]!;
    switch (b.kind) {
      case 'heading': {
        const fs = H_SIZE[b.level - 1]!;
        // Space above a heading separates it from what came before. At the
        // top of a page nothing came before, and the gap would only push
        // the page's first line down.
        if (!atPageTop()) y -= H_BEFORE[b.level - 1]!;
        const lines = headingLines(b, headingIndex, dropped);
        const own = lines.reduce((n, l) => n + heightOfLine(l, fs), 0) + H_AFTER[b.level - 1]!;
        /**
         * KEEP WITH NEXT — see `leadOf`. When what follows is taller than a
         * page (a full-page picture), keeping it is impossible, and the old
         * two-lines rule is still better than nothing.
         */
        const next = await leadOf(j + 1);
        keepTogether(own + next <= pageBody() ? own + next : own + BODY_SIZE * leading * 2);
        // Recorded AFTER the keep check, so the page is the one the
        // heading actually prints on rather than the one it was about to
        // overflow — which is the off-by-one a contents page shows up.
        headingPages.set(headingIndex, pdf.getPageCount());
        headingDest.set(headingIndex, { page, top: y });
        const slug = headingSlug(plain(b.runs));
        if (slug && !anchors.has(slug)) anchors.set(slug, headingIndex);
        headingIndex += 1;
        // A heading is ranged or centred, never justified — see `DocAlign`.
        drawLines(lines, fs, 0, ink, undefined, ranged(b.align));
        y -= H_AFTER[b.level - 1]!;
        break;
      }

      case 'toc': {
        /**
         * ── THE CONTENTS PAGE ────────────────────────────────────────
         *
         * Entry, leader dots, page number. The dots are what make a long
         * title and a short one both readable across the measure, and
         * they are why a contents page looks like one rather than like a
         * list: the eye follows them to the number.
         *
         * On the FIRST pass the numbers are not known yet, so the space
         * is drawn and left blank. The lines are identical either way,
         * which is what keeps the two passes paginating the same.
         */
        const entries = tocEntries(blocks as Block[]);
        if (!entries.length) break;
        const titleFs = H_SIZE[1]!;
        y -= H_BEFORE[1]!;
        drawLines(layout([{ text: 'Contents', bold: true }], f, titleFs, colWidth, dropped),
          titleFs, 0, ink);
        y -= H_AFTER[1]!;
        const fs = BODY_SIZE;
        const lineH = fs * leading;
        entries.forEach((entry, n) => {
          need(lineH);
          // Indented by level, so the shape of the document is visible.
          const indent = (entry.level - 1) * 16;
          const at = known?.get(entry.index);
          const number = at ? String(at) : '';
          const numberFont = f.base('regular');
          const numberW = numberFont.widthOfTextAtSize(number, fs);
          const parts = shapeRun(entry.text, entry.level === 1 ? 'bold' : 'regular', f, dropped);
          const baseline = y - fs;
          let x = MARGIN + indent;
          for (const part of parts) {
            page.drawText(part.text, { x, y: baseline, size: fs, font: part.font, color: ink });
            x += part.font.widthOfTextAtSize(part.text, fs);
          }
          const right = MARGIN + colWidth;
          if (number) {
            page.drawText(number, {
              x: right - numberW, y: baseline, size: fs, font: numberFont, color: ink,
            });
            // Leader dots, stopping short of both ends so nothing collides.
            const from = x + 6;
            const to = right - numberW - 6;
            if (to > from) {
              const dot = numberFont.widthOfTextAtSize('.', fs);
              const count = Math.floor((to - from) / (dot * 2));
              for (let d = 0; d < count; d++) {
                page.drawText('.', {
                  x: from + d * dot * 2, y: baseline, size: fs, font: numberFont, color: hair,
                });
              }
            }
          }
          /**
           * The whole entry is a link to its heading — what every reader of
           * a PDF with a contents page reaches for, and what Word's own
           * contents field does. The target is resolved once the heading has
           * been set, which on this page it has not.
           */
          markLink({ heading: entry.index }, MARGIN + indent, baseline,
            right - MARGIN - indent, right - MARGIN - indent, fs);
          y -= lineH;
          if (n === entries.length - 1) y -= 10;
        });
        break;
      }
      case 'para': {
        const lines = layout(b.runs, f, BODY_SIZE, colWidth, dropped);
        if (introduces(b, all[j + 1]) && lines.length <= 3) {
          keepTogether(openingHeight(lines, BODY_SIZE) + 7 + await leadOf(j + 1));
        }
        drawLines(lines, BODY_SIZE, 0, ink, undefined, b.align ?? 'left', true);
        y -= 7;
        break;
      }
      case 'list': {
        const indent = 18 + b.level * 16;
        const marker = b.index > 0 && b.ordered ? `${b.index}.` : b.level > 0 ? '–' : '•';
        drawLines(
          layout(b.runs, f, BODY_SIZE, colWidth - indent, dropped), BODY_SIZE, indent, ink,
          // A continuation paragraph under a bullet gets no marker of its own.
          b.index === 0 && !b.ordered && b.level > 0
            ? undefined
            : { text: marker, font: f.base('regular') },
          'left', true,
        );
        y -= 3;
        break;
      }
      case 'quote': {
        const indent = 24;
        const top = y;
        drawLines(
          layout(b.runs.map((r) => ({ ...r, italic: true })), f, BODY_SIZE, colWidth - indent, dropped),
          BODY_SIZE, indent, muted, undefined, 'left', true,
        );
        // Only rule the part that stayed on THIS page — a bar drawn from a
        // remembered `top` across a page break runs off the bottom.
        if (y < top) {
          page.drawLine({
            start: { x: MARGIN + 8, y: top - 2 }, end: { x: MARGIN + 8, y: Math.max(y + 4, floor) },
            thickness: 2, color: hair,
          });
        }
        y -= 7;
        break;
      }
      case 'code': {
        const fs = 9.5;
        const lineH = fs * 1.4;
        const codeInk = rgb(0.16, 0.18, 0.22);
        for (const raw of b.text.split('\n')) {
          need(lineH);
          page.drawRectangle({
            x: MARGIN, y: y - lineH + 2, width: colWidth, height: lineH,
            color: rgb(0.965, 0.965, 0.972),
          });
          /**
           * Through the same per-character font choice as the prose. A code
           * line used to go straight to one face via `winAnsi`, which let a
           * character that face lacks through as an empty box and counted
           * nothing.
           */
          let x = MARGIN + 8;
          for (const part of shapeRun(raw, 'mono', f, dropped)) {
            page.drawText(part.text, { x, y: y - fs, size: fs, font: part.font, color: codeInk });
            x += part.font.widthOfTextAtSize(part.text, fs);
          }
          y -= lineH;
        }
        y -= 10;
        break;
      }
      case 'space': {
        // Never at the top of a fresh page: leading a page with blank inches
        // looks like a fault, and the space was asked for BETWEEN two things.
        const room = Math.max(0, b.points);
        if (y < size.h - MARGIN - topOffset) y -= room;
        if (y < bodyFloor()) newPage();
        break;
      }
      case 'pagebreak':
        /**
         * Only when there is something on this page. A break at the very top —
         * which is what a document opening with one produces — would otherwise
         * emit a blank first page, and blank pages in a contract look like a
         * printing fault.
         */
        if (y < size.h - MARGIN - topOffset - 1) newPage();
        break;
      case 'rule':
        need(20);
        y -= 8;
        page.drawLine({ start: { x: MARGIN, y }, end: { x: size.w - MARGIN, y }, thickness: 0.7, color: hair });
        y -= 14;
        break;
      case 'image': {
        const box = await imageBox(b);
        const caption = b.alt ? layout([{ text: b.alt, italic: true }], f, 9, colWidth, dropped) : [];
        const captionH = caption.length * 9 * leading;
        /**
         * A picture and its caption stay together — a caption at the top of
         * a page describes nothing the reader can see. And a picture right
         * above a heading is that section's opener (a chapter's photograph,
         * a diagram introducing it), so it keeps with the heading too rather
         * than being left at the foot of the chapter before.
         */
        const own = (box ? box.h : 0) + (captionH ? 6 + captionH : 0);
        const opener = all[j + 1]?.kind === 'heading' ? await leadOf(j + 1) : 0;
        keepTogether(own + opener <= pageBody() ? own + opener : own);
        if (box) {
          // A picture taller than what is left gets the next page rather
          // than being cut in half.
          if (y - box.h < bodyFloor()) newPage();
          const x = b.align === 'left'
            ? MARGIN
            : b.align === 'right'
              ? MARGIN + colWidth - box.w
              : MARGIN + (colWidth - box.w) / 2;
          page.drawImage(box.embedded, { x, y: y - box.h, width: box.w, height: box.h });
          y -= box.h + 6;
        }
        if (caption.length) drawLines(caption, 9, 0, muted);
        y -= 10;
        break;
      }
      case 'table': {
        const widths = tableWidths(b);
        const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((n, w) => n + w, 0));
        const align = (i: number): DocAlign => b.align?.[i] ?? 'left';
        const fs = TABLE_FS;
        const PAD = TABLE_PAD;

        // The header row never sits alone at the foot of a page: it goes
        // over with the first row it labels.
        keepTogether(await leadOf(j));

        const drawRow = (cells: Inline[][], header: boolean) => {
          const laid = layRow(cells, header, widths, dropped);
          const rowH = rowHeight(laid);
          /**
           * ── THE HEADER FOLLOWS THE TABLE ONTO THE NEXT PAGE ───────────────
           *
           * Word repeats it and so must this: a table that breaks across pages
           * leaves the reader on page two with four unlabelled columns. The
           * recursion is safe because the repeat is drawn on a FRESH page,
           * where it always fits.
           */
          /**
           * A CELL CAN CARRY A FOOTNOTE TOO — and this is the one place that
           * draws its own text instead of going through `drawLines`, so it is
           * the one place that has to ask for the room itself. Found by
           * reading a rendered invoice: the mark was set in the cell and its
           * note was simply not at the foot of the page, because nothing had
           * ever told the page it existed.
           */
          const cellPieces = laid.flat().flat();
          const { add, height, chrome } = noteCost(cellPieces);
          if (y - rowH - height - chrome < bodyFloor()) {
            newPage();
            if (!header && b.header.length) drawRow(b.header, true);
          }
          holdNotes(add, cellPieces.filter((p) => p.run.footnote).map((p) => p.run));
          if (header) {
            page.drawRectangle({
              x: MARGIN, y: y - rowH, width: colWidth, height: rowH, color: rgb(0.955, 0.955, 0.962),
            });
          }
          laid.forEach((lines, i) => {
            let ly = y - 5;
            for (const line of lines) {
              const lineWidth = line.reduce((n, piece) => n + piece.width, 0);
              const slack = Math.max(0, widths[i]! - PAD * 2 - lineWidth);
              const a = align(i);
              const offset = a === 'center' ? slack / 2 : a === 'right' ? slack : 0;
              let x = xs[i]! + PAD + offset;
              line.forEach((piece, pieceIndex) => {
                /**
                 * A link in a cell is a link — blue, underlined and
                 * clickable — exactly as it is in a paragraph. Cells drew
                 * their own text and had simply never been told.
                 */
                const target = linkTarget(piece.run.link);
                const cellInk = target
                  ? (piece.run.color ? inkOf(piece.run.color, linkBlue) : linkBlue)
                  : inkOf(piece.run.color, ink);
                const baseline = ly - fs + (piece.run.footnote ? piece.size * SUP_RISE : 0);
                const continues = !!target && line[pieceIndex + 1]?.run.link === piece.run.link;
                const visible = continues ? piece.width : visibleWidth(piece, piece.width);
                if (piece.run.highlight) {
                  page.drawRectangle({
                    x: x - 0.5, y: ly - fs - piece.size * 0.22,
                    width: piece.width + 1, height: piece.size * 1.06,
                    color: inkOf(piece.run.highlight, hair),
                  });
                }
                page.drawText(piece.text, {
                  x,
                  // Raised, like every other footnote mark in the document.
                  y: baseline,
                  size: piece.size, font: piece.font, color: cellInk,
                });
                if (piece.run.underline || target) {
                  page.drawLine({
                    start: { x, y: ly - fs - piece.size * 0.13 },
                    end: { x: x + (piece.run.underline ? piece.width : visible), y: ly - fs - piece.size * 0.13 },
                    thickness: 0.5, color: cellInk,
                  });
                }
                if (target) markLink(target, x, ly - fs, piece.width, visible, piece.size);
                x += piece.width;
              });
              ly -= fs * 1.4;
            }
          });
          page.drawLine({
            start: { x: MARGIN, y: y - rowH }, end: { x: size.w - MARGIN, y: y - rowH },
            thickness: 0.5, color: hair,
          });
          y -= rowH;
        };
        if (b.header.length) drawRow(b.header, true);
        for (const r of b.rows) drawRow(r, false);
        y -= 12;
        break;
      }
    }
  }

  /**
   * The last page has no page turn left to set its notes, so it is done here.
   * Leaving this out loses exactly one note, on exactly the last page, which
   * is the kind of thing a short test never reaches.
   */
  flushNotes();

  // Page numbers last, once the count is known. A one-page memo does not get
  // one — nobody numbers a single page.
  const pages = pdf.getPages();
  /**
   * ── RUNNING HEADER, FOOTER AND PAGE NUMBER ────────────────────────────────
   *
   * Drawn after the body, because `{pages}` cannot be known until the document
   * has finished paginating — which is exactly why "Page 2 of 7" is worth
   * having and why a one-pass renderer cannot produce it.
   *
   * Every line is set through `shapeRun`, so a header in Hindi works like any
   * other text rather than being the one place that quietly cannot.
   */
  const chrome = (text: string, atY: number, p: PDFPage, total: number, index: number) => {
    const filled = text
      .replace(/\{page\}/gi, String(index + 1))
      .replace(/\{pages\}/gi, String(total));
    const parts = shapeRun(filled, 'regular', f, dropped);
    const width = parts.reduce((n, part) => n + part.font.widthOfTextAtSize(part.text, 9), 0);
    let x = (size.w - width) / 2;
    for (const part of parts) {
      p.drawText(part.text, { x, y: atY, size: 9, font: part.font, color: muted });
      x += part.font.widthOfTextAtSize(part.text, 9);
    }
  };

  const headerText = String(spec.header ?? '').trim();
  const footerText = String(spec.footer ?? '').trim();
  pages.forEach((p, i) => {
    if (headerText) chrome(headerText, size.h - MARGIN + 6, p, pages.length, i);
    if (footerText) chrome(footerText, MARGIN - 30, p, pages.length, i);
    // The bare page number stays for a multi-page document with no footer of
    // its own; a document that supplies one can put {page} wherever it likes.
    if (!footerText && pages.length > 1) {
      const label = String(i + 1);
      const pageFont = f.base('regular');
      const w = pageFont.widthOfTextAtSize(label, 9);
      p.drawText(label, { x: (size.w - w) / 2, y: MARGIN - 18, size: 9, font: pageFont, color: muted });
    }
  });

  /**
   * ── THE LINKS, MADE REAL ────────────────────────────────────────────────
   *
   * One `/Link` annotation per rectangle collected above. No border (the
   * text is already blue and underlined) and no appearance stream, so there
   * is nothing for a reader to composite — the exported file stays free of
   * transparency, which is what keeps it rendering on iOS.
   *
   * A web link carries a URI action. A jump to a heading carries a `/Dest`:
   * the heading's page, with its top at the top of the window. A `#name`
   * that matches no heading is left as styled text, not a link to nowhere.
   */
  const ctx = pdf.context;
  const destOf = (index: number | undefined) => {
    const at = index === undefined ? undefined : headingDest.get(index);
    if (!at) return null;
    return ctx.obj([at.page.ref, 'XYZ', null, Math.min(size.h, at.top + 6), null]);
  };
  for (const hit of linkHits) {
    const t = hit.target as any;
    let action: Record<string, unknown> | null = null;
    if (t?.uri) {
      action = { A: ctx.obj({ Type: 'Action', S: 'URI', URI: PDFHexString.of(asciiHex(t.uri)) }) };
    } else {
      const dest = destOf(t?.heading ?? (t?.anchor ? anchors.get(t.anchor) : undefined));
      if (dest) action = { Dest: dest };
    }
    if (!action) continue;
    const annot = ctx.register(ctx.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [hit.x1, hit.y1, hit.x2, hit.y2].map((n) => Math.round(n * 100) / 100),
      Border: [0, 0, 0],
      // Printable, so a printed-to-PDF copy keeps its links.
      F: 4,
      ...action,
    }));
    hit.page.node.addAnnot(annot);
  }

  /**
   * ── BOOKMARKS ───────────────────────────────────────────────────────────
   *
   * The sidebar every PDF reader shows: the headings, nested, each a jump.
   * It is how a reader moves around a long document on a phone, where a
   * contents page is three pages of scrolling away. Same headings and same
   * depth as the contents page, and the title is not an entry in itself.
   */
  type Mark = { title: string; dest: ReturnType<typeof destOf>; level: number; children: Mark[] };
  const roots: Mark[] = [];
  const stack: Mark[] = [];
  let ordinal = 0;
  for (const b of all) {
    if (b.kind !== 'heading') continue;
    const index = ordinal;
    ordinal += 1;
    if (index === 0 && b.level === 1) continue;
    if (b.level > TOC_DEPTH) continue;
    const dest = destOf(index);
    if (!dest) continue;
    const label = numbers.get(index)?.number;
    const mark: Mark = { title: `${label ? `${label} ` : ''}${plain(b.runs)}`, dest, level: b.level, children: [] };
    while (stack.length && stack[stack.length - 1]!.level >= b.level) stack.pop();
    (stack.length ? stack[stack.length - 1]!.children : roots).push(mark);
    stack.push(mark);
  }
  if (roots.length) {
    const outlineRef = ctx.nextRef();
    /** Writes one level of siblings and returns how many items are open below it. */
    const writeLevel = (marks: Mark[], parent: ReturnType<typeof ctx.nextRef>): {
      first: ReturnType<typeof ctx.nextRef>; last: ReturnType<typeof ctx.nextRef>; count: number;
    } => {
      const refs = marks.map(() => ctx.nextRef());
      let count = 0;
      marks.forEach((mark, i) => {
        const dict: Record<string, unknown> = {
          Title: PDFHexString.fromText(mark.title),
          Parent: parent,
          Dest: mark.dest,
        };
        if (i > 0) dict.Prev = refs[i - 1];
        if (i < marks.length - 1) dict.Next = refs[i + 1];
        if (mark.children.length) {
          const sub = writeLevel(mark.children, refs[i]!);
          dict.First = sub.first;
          dict.Last = sub.last;
          // Open: a short outline reads better unfolded than as a column of
          // arrows the reader has to click one by one.
          dict.Count = sub.count;
          count += sub.count;
        }
        ctx.assign(refs[i]!, ctx.obj(dict as never));
        count += 1;
      });
      return { first: refs[0]!, last: refs[refs.length - 1]!, count };
    };
    const top = writeLevel(roots, outlineRef);
    ctx.assign(outlineRef, ctx.obj({ Type: 'Outlines', First: top.first, Last: top.last, Count: top.count }));
    pdf.catalog.set(PDFName.of('Outlines'), outlineRef);
  }

  pdf.setTitle(spec.title || 'Document');
  pdf.setProducer('Voidspace');
  pdf.setCreator('Voidspace');

  const bytes = await pdf.save();
  return {
    blob: new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }),
    pages: pages.length,
    droppedGlyphs: dropped.n,
    headingPages,
  };
}
