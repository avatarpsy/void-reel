/**
 * REAL FONTS IN THE PDF, instead of the fourteen the format was born with.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * WHAT THIS REPLACES — NOT A MISSING FEATURE, DATA LOSS
 * ══════════════════════════════════════════════════════════════════════════
 * pdf-lib's `StandardFonts` are the PDF base-14 — Helvetica, Times, Courier —
 * and they can only be encoded as WinAnsi: 224 characters of Western Europe.
 * Everything else was transliterated where possible and DROPPED where not, and
 * the exporter counted the casualties so the caller could apologise for them.
 *
 * What fell out of documents was not exotic. The rupee sign. A Polish or Turkish
 * name. Greek in a formula. Any Hindi at all. For a company in Hyderabad writing
 * to Indian customers, "your PDF cannot contain your own language" is not a
 * limitation, it is a product that does not work.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * SUBSETS, FETCHED ONLY WHEN THE TEXT NEEDS THEM
 * ══════════════════════════════════════════════════════════════════════════
 * Noto is published per script, which is exactly the shape this wants: a
 * document in English fetches two small files, one with a Hindi paragraph
 * fetches Devanagari as well, and a board that never exports a PDF downloads no
 * fonts at all — every import here is a URL resolved at render time.
 *
 * `@pdf-lib/fontkit` reads WOFF directly (NOT WOFF2 — see pdf-fonts.test.ts),
 * so the web font file is what gets embedded; pdf-lib then subsets it again to
 * the glyphs actually used, which is why a document backed by a full Unicode
 * family still weighs a couple of hundred kilobytes.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * ONE FONT CANNOT SET EVERY SCRIPT, SO THE PIECES CHOOSE
 * ══════════════════════════════════════════════════════════════════════════
 * A PDF text operation draws with ONE font, so mixed text has to be cut into
 * runs that each have a face able to set them. `pick` answers that per
 * character and `layout` in pdf.ts does the cutting. A character no loaded face
 * can set is still REPORTED rather than silently removed — the difference
 * between a known gap and a lie.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * A FACE IS ASKED WHAT IT HAS, NOT WHAT ITS RANGE SAYS (25 Oct 2026)
 * ══════════════════════════════════════════════════════════════════════════
 * `pick` used to trust the subset's declared range, and the hand-written Latin
 * range included the whole currency block. The Latin FILE holds the euro and
 * nothing else from it — the rupee is in Latin Extended. So a bold "₹99" was
 * handed to the bold Latin face, fontkit answered with glyph 0 (.notdef), and
 * the page showed an empty box. Worse, pdf-lib's subsetter has no width entry
 * for glyph 0, so the reader drew the box a full em wide and the words after it
 * slid into the next word's space ("₹99, or" printed as "▯99,or") — and
 * `droppedGlyphs` said 0, because nothing had been dropped as far as `pick`
 * knew. Now a face covers a character only if its own cmap has it, the ranges
 * are copied from the package's `unicode.json`, and every style carries Latin
 * Extended.
 */
import type { PDFDocument, PDFFont } from 'pdf-lib';

/** Sans — Noto Sans, every subset a document uses in each style it ships. */
import sansLatin400 from '@fontsource/noto-sans/files/noto-sans-latin-400-normal.woff?url';
import sansLatin700 from '@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff?url';
import sansLatin400i from '@fontsource/noto-sans/files/noto-sans-latin-400-italic.woff?url';
import sansLatin700i from '@fontsource/noto-sans/files/noto-sans-latin-700-italic.woff?url';
import sansLatinExt400 from '@fontsource/noto-sans/files/noto-sans-latin-ext-400-normal.woff?url';
import sansLatinExt700 from '@fontsource/noto-sans/files/noto-sans-latin-ext-700-normal.woff?url';
import sansLatinExt400i from '@fontsource/noto-sans/files/noto-sans-latin-ext-400-italic.woff?url';
import sansLatinExt700i from '@fontsource/noto-sans/files/noto-sans-latin-ext-700-italic.woff?url';
import sansCyr400 from '@fontsource/noto-sans/files/noto-sans-cyrillic-400-normal.woff?url';
import sansCyr700 from '@fontsource/noto-sans/files/noto-sans-cyrillic-700-normal.woff?url';
import sansGreek400 from '@fontsource/noto-sans/files/noto-sans-greek-400-normal.woff?url';
import sansGreek700 from '@fontsource/noto-sans/files/noto-sans-greek-700-normal.woff?url';
import sansDeva400 from '@fontsource/noto-sans/files/noto-sans-devanagari-400-normal.woff?url';
import sansDeva700 from '@fontsource/noto-sans/files/noto-sans-devanagari-700-normal.woff?url';
import sansViet400 from '@fontsource/noto-sans/files/noto-sans-vietnamese-400-normal.woff?url';
import sansViet700 from '@fontsource/noto-sans/files/noto-sans-vietnamese-700-normal.woff?url';

/** Serif — Noto Serif, for the scripts it ships. */
import serifLatin400 from '@fontsource/noto-serif/files/noto-serif-latin-400-normal.woff?url';
import serifLatin700 from '@fontsource/noto-serif/files/noto-serif-latin-700-normal.woff?url';
import serifLatin400i from '@fontsource/noto-serif/files/noto-serif-latin-400-italic.woff?url';
import serifLatin700i from '@fontsource/noto-serif/files/noto-serif-latin-700-italic.woff?url';
import serifLatinExt400 from '@fontsource/noto-serif/files/noto-serif-latin-ext-400-normal.woff?url';
import serifLatinExt700 from '@fontsource/noto-serif/files/noto-serif-latin-ext-700-normal.woff?url';
import serifLatinExt400i from '@fontsource/noto-serif/files/noto-serif-latin-ext-400-italic.woff?url';
import serifLatinExt700i from '@fontsource/noto-serif/files/noto-serif-latin-ext-700-italic.woff?url';
import serifCyr400 from '@fontsource/noto-serif/files/noto-serif-cyrillic-400-normal.woff?url';
import serifCyr700 from '@fontsource/noto-serif/files/noto-serif-cyrillic-700-normal.woff?url';
import serifGreek400 from '@fontsource/noto-serif/files/noto-serif-greek-400-normal.woff?url';
import serifGreek700 from '@fontsource/noto-serif/files/noto-serif-greek-700-normal.woff?url';
import serifViet400 from '@fontsource/noto-serif/files/noto-serif-vietnamese-400-normal.woff?url';
import serifViet700 from '@fontsource/noto-serif/files/noto-serif-vietnamese-700-normal.woff?url';

/**
 * India's own scripts, each its own Noto family.
 *
 * Added because the company writing these documents is in Hyderabad: a tool
 * that cannot set a customer's name in Telugu is not a document tool for them.
 * Each is fetched only when the text contains that script, so a document in
 * English costs nothing for any of it.
 */
import indTelugu400 from '@fontsource/noto-sans-telugu/files/noto-sans-telugu-telugu-400-normal.woff?url';
import indTelugu700 from '@fontsource/noto-sans-telugu/files/noto-sans-telugu-telugu-700-normal.woff?url';
import indTamil400 from '@fontsource/noto-sans-tamil/files/noto-sans-tamil-tamil-400-normal.woff?url';
import indTamil700 from '@fontsource/noto-sans-tamil/files/noto-sans-tamil-tamil-700-normal.woff?url';
import indBengali400 from '@fontsource/noto-sans-bengali/files/noto-sans-bengali-bengali-400-normal.woff?url';
import indBengali700 from '@fontsource/noto-sans-bengali/files/noto-sans-bengali-bengali-700-normal.woff?url';
import indGujarati400 from '@fontsource/noto-sans-gujarati/files/noto-sans-gujarati-gujarati-400-normal.woff?url';
import indGujarati700 from '@fontsource/noto-sans-gujarati/files/noto-sans-gujarati-gujarati-700-normal.woff?url';
import indKannada400 from '@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-400-normal.woff?url';
import indKannada700 from '@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-700-normal.woff?url';

export type Style = 'regular' | 'bold' | 'italic' | 'boldItalic' | 'mono';

type Covers = (cp: number) => boolean;

interface Face {
  url: string;
  style: Style;
  /**
   * The subset's DECLARED range. It decides whether the file is fetched, and
   * which face is tried first — never, on its own, whether a character is set
   * from it. That is the file's own cmap; see the note at the top.
   */
  covers: Covers;
}

/**
 * A CSS `unicode-range` — `U+0000-00FF,U+0131,…` — as a test.
 *
 * Copied verbatim from each package's `unicode.json`, which is the range the
 * subset FILE was cut to. Still only a hint: fontsource's Noto Serif "math"
 * subset declares the arrows and does not contain them.
 */
function unicodeRange(spec: string): Covers {
  const spans: Array<[number, number]> = spec.split(',').map((part) => {
    const [a, b] = part.trim().replace(/^U\+/i, '').split('-');
    const from = parseInt(a!, 16);
    return [from, b ? parseInt(b, 16) : from];
  });
  return (cp) => spans.some(([a, b]) => cp >= a && cp <= b);
}

const LATIN = unicodeRange('U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD');
/** Where the rupee (U+20B9) actually lives — U+20AD-20C0. */
const LATIN_EXT = unicodeRange('U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF');
const CYRILLIC = unicodeRange('U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116');
const GREEK = unicodeRange('U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF');
const DEVANAGARI = unicodeRange('U+0900-097F,U+1CD0-1CF9,U+200C-200D,U+20A8,U+20B9,U+20F0,U+25CC,U+A830-A839,U+A8E0-A8FF');
const BENGALI = unicodeRange('U+0951-0952,U+0964-0965,U+0980-09FE,U+1CD0,U+1CD2,U+1CD5-1CD6,U+1CD8,U+1CE1,U+1CEA,U+1CED,U+1CF2,U+1CF5-1CF7,U+200C-200D,U+20B9,U+25CC,U+A8F1');
const GUJARATI = unicodeRange('U+0951-0952,U+0964-0965,U+0A80-0AFF,U+200C-200D,U+20B9,U+25CC,U+A830-A839');
const TAMIL = unicodeRange('U+0964-0965,U+0B82-0BFA,U+200C-200D,U+20B9,U+25CC');
const TELUGU = unicodeRange('U+0951-0952,U+0964-0965,U+0C00-0C7F,U+1CDA,U+1CF2,U+200C-200D,U+25CC');
const KANNADA = unicodeRange('U+0951-0952,U+0964-0965,U+0C80-0CF3,U+1CD0,U+1CD2-1CD3,U+1CDA,U+1CF2,U+1CF4,U+200C-200D,U+20B9,U+25CC,U+A830-A835');
const VIETNAMESE = unicodeRange('U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB');

/**
 * What the PDF base-14 can encode — Latin-1 plus cp1252's additions.
 *
 * Kept because it is the FLOOR. If a web font cannot be fetched (offline, a
 * blocked asset, a stale cache) the document must still be set in something,
 * and that something is the fourteen fonts every PDF reader has built in.
 * Without this floor a failed fetch produced a document with no glyphs at all
 * and a dropped-character count equal to its own length — caught by a test that
 * runs with no network, which is exactly the condition it describes.
 */
const CP1252_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
const WINANSI: Covers = (cp) =>
  (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)
  || CP1252_EXTRA.has(String.fromCodePoint(cp));

const face = (url: string, style: Style, covers: Covers): Face => ({ url, style, covers });

/** One subset in the four text styles, for the subsets that ship all four. */
const fourStyles = (covers: Covers, r: string, b: string, i: string, bi: string): Face[] => [
  face(r, 'regular', covers), face(b, 'bold', covers),
  face(i, 'italic', covers), face(bi, 'boldItalic', covers),
];

function facesFor(serif: boolean): Face[] {
  /**
   * Latin Extended in EVERY style, not only regular. It is where the rupee is,
   * so with a regular face alone a bold "₹" had no bold face that held it.
   */
  const latin = serif
    ? [
      ...fourStyles(LATIN, serifLatin400, serifLatin700, serifLatin400i, serifLatin700i),
      ...fourStyles(LATIN_EXT, serifLatinExt400, serifLatinExt700, serifLatinExt400i, serifLatinExt700i),
      face(serifCyr400, 'regular', CYRILLIC), face(serifCyr700, 'bold', CYRILLIC),
      face(serifGreek400, 'regular', GREEK), face(serifGreek700, 'bold', GREEK),
      face(serifViet400, 'regular', VIETNAMESE), face(serifViet700, 'bold', VIETNAMESE),
    ]
    : [
      ...fourStyles(LATIN, sansLatin400, sansLatin700, sansLatin400i, sansLatin700i),
      ...fourStyles(LATIN_EXT, sansLatinExt400, sansLatinExt700, sansLatinExt400i, sansLatinExt700i),
      face(sansCyr400, 'regular', CYRILLIC), face(sansCyr700, 'bold', CYRILLIC),
      face(sansGreek400, 'regular', GREEK), face(sansGreek700, 'bold', GREEK),
      face(sansViet400, 'regular', VIETNAMESE), face(sansViet700, 'bold', VIETNAMESE),
    ];
  return [
    ...latin,
    // Devanagari ships in the sans family only. Hindi set in Noto Sans inside a
    // serif document is far better than Hindi that is missing.
    face(sansDeva400, 'regular', DEVANAGARI), face(sansDeva700, 'bold', DEVANAGARI),
    face(indTelugu400, 'regular', TELUGU), face(indTelugu700, 'bold', TELUGU),
    face(indTamil400, 'regular', TAMIL), face(indTamil700, 'bold', TAMIL),
    face(indBengali400, 'regular', BENGALI), face(indBengali700, 'bold', BENGALI),
    face(indGujarati400, 'regular', GUJARATI), face(indGujarati700, 'bold', GUJARATI),
    face(indKannada400, 'regular', KANNADA), face(indKannada700, 'bold', KANNADA),
    // Mono is Latin-only by nature; `code` in another script is vanishingly rare
    // and falls through the ladder to a face that can set it.
    face(sansLatin400, 'mono', LATIN),
  ];
}

export interface DocumentFonts {
  /**
   * The face to set this character in for the style asked for, or null when no
   * loaded face has it. Null is the signal to report a dropped glyph.
   */
  pick(style: Style, codePoint: number): PDFFont | null;
  /** Always a real font — for measuring, and for text with nothing awkward in it. */
  base(style: Style): PDFFont;
}

/**
 * Bold italic degrades to bold, then italic, then regular — the ladder a word
 * processor walks. Text is never left unset for want of a slant.
 */
const LADDER: Record<Style, Style[]> = {
  regular: ['regular', 'bold', 'italic', 'boldItalic'],
  bold: ['bold', 'regular', 'boldItalic', 'italic'],
  italic: ['italic', 'regular', 'boldItalic', 'bold'],
  boldItalic: ['boldItalic', 'bold', 'italic', 'regular'],
  mono: ['mono', 'regular', 'bold'],
};

/**
 * What a loaded font can really set: its declared range AND its own cmap.
 *
 * The cmap is the truth (`getCharacterSet` is fontkit's `characterSet` for an
 * embedded face, the encoding's code points for a standard one). The range is
 * kept in the test only so a face is not used for characters it was not cut
 * for — Latin Extended repeats basic Latin, and the first face that answers
 * must stay the Latin one or a document's spacing changes between runs.
 */
function coverageOf(f: Face, font: PDFFont): Covers {
  let set: Set<number> | null = null;
  try { set = new Set(font.getCharacterSet()); } catch { set = null; }
  if (!set || !set.size) return f.covers;
  const has = set;
  return (cp) => f.covers(cp) && has.has(cp);
}

/**
 * Fetch and embed exactly the faces this document needs.
 *
 * A face that will not load is not fatal: the document is set in what did load
 * and `pick` reports whatever it then cannot place. A PDF missing one accent
 * beats no PDF at all.
 */
export async function loadDocumentFonts(
  pdf: PDFDocument,
  serif: boolean,
  text: string,
): Promise<DocumentFonts> {
  const fontkit = (await import('@pdf-lib/fontkit')).default;
  pdf.registerFontkit(fontkit as never);

  const faces = facesFor(serif);
  const needed = new Set<Face>();
  // Latin always: digits, punctuation and spaces live there whatever the script.
  for (const f of faces) if (f.covers === LATIN) needed.add(f);
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x80) continue;
    for (const f of faces) if (f.covers(cp)) needed.add(f);
  }

  const loaded = await Promise.all([...needed].map(async (f) => {
    try {
      const res = await fetch(f.url);
      if (!res.ok) return null;
      const font = await pdf.embedFont(await res.arrayBuffer(), { subset: true });
      return { face: f, font, covers: coverageOf(f, font) };
    } catch {
      // Falls through to the standard faces below.
      return null;
    }
  }));

  /**
   * ORDERED BY THE FACE LIST, not by which fetch finished first.
   *
   * `pick` returns the FIRST face that covers a character, so completion order
   * would decide whether an accented letter came from the Latin face or the
   * Latin-Extended one — a document whose typography changed between runs for
   * no reason anybody could see.
   */
  type Loaded = { face: Face; font: PDFFont; covers: Covers };
  const embedded: Loaded[] = faces
    .map((f) => loaded.find((e) => e && e.face === f))
    .filter((e): e is Loaded => !!e);

  /**
   * THE FLOOR, always embedded and always last. Web fonts win where they
   * loaded; where none did, the document is still set in the base-14 rather
   * than coming out empty.
   */
  const { StandardFonts } = await import('pdf-lib');
  const std: Array<[Style, string]> = serif
    ? [['regular', StandardFonts.TimesRoman], ['bold', StandardFonts.TimesRomanBold],
      ['italic', StandardFonts.TimesRomanItalic], ['boldItalic', StandardFonts.TimesRomanBoldItalic],
      ['mono', StandardFonts.Courier]]
    : [['regular', StandardFonts.Helvetica], ['bold', StandardFonts.HelveticaBold],
      ['italic', StandardFonts.HelveticaOblique], ['boldItalic', StandardFonts.HelveticaBoldOblique],
      ['mono', StandardFonts.Courier]];
  for (const [style, name] of std) {
    embedded.push({ face: face('', style, WINANSI), font: await pdf.embedFont(name as never), covers: WINANSI });
  }

  const byStyle = (style: Style) => embedded.filter((e) => e.face.style === style);
  const fallback = embedded[embedded.length - 1]!.font;

  return {
    pick(style, cp) {
      for (const s of LADDER[style]) {
        for (const e of byStyle(s)) if (e.covers(cp)) return e.font;
      }
      return null;
    },
    base(style) {
      for (const s of LADDER[style]) {
        const first = byStyle(s)[0];
        if (first) return first.font;
      }
      return fallback;
    },
  };
}
