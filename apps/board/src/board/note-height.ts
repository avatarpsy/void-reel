/**
 * HOW TALL A NOTE REALLY IS — not what its `xywh` says.
 *
 * A note draws as tall as its text, and its stored height can be far short of
 * that: a three-page document stored h=1120 and drew 2292 (near.ts, measured).
 * In a tab that is not painting (an unattended editor window, a background
 * tab) nothing updates the stored height at all. Every layout pass that read
 * `xywh` therefore saw a short document, and the QA board of 30 Oct had its
 * sheet card placed over the bottom third of a positioning document, where it
 * stayed through the agent's own rearrange.
 *
 * So layout asks here: the drawn height when the note is on screen, otherwise
 * an estimate from its blocks, and never less than the stored height. The
 * estimate uses the card calibration in `compose.ts` (`cardHeight`), rounded up:
 * over-estimating costs whitespace, under-estimating costs a collision.
 *
 * Imports nothing from the board, so `space.ts` can use it without a cycle.
 */

/** Same numbers as `compose.ts` (measured on live boards, 5 Oct). */
const NOTE_INSET = 80;
const FONT = 16;
const GLYPH_EM = 0.6;
const LINE_EM = 1.5;
const BLOCK_MARGIN = 6;
const HEADING_SCALE = 1.3;
const HEADING_LINES = 1.7;
const NOTE_PAD = 195;
/** A table row draws about two body lines tall with its cell padding. */
const TABLE_ROW_LINES = 1.8;

export interface NoteBlockOutline {
  kind: 'text' | 'heading' | 'list' | 'table' | 'divider' | 'image' | 'other';
  text?: string;
  /** Tables: rows. */
  rows?: number;
  /** Images: drawn height in model units when known. */
  h?: number;
}

/** Lines a run of words takes at `perLine` characters, breaking at spaces. */
function wrappedLines(body: string, perLine: number): number {
  let lines = 1;
  let used = 0;
  for (const word of body.split(/\s+/).filter(Boolean)) {
    let len = word.length;
    if (used > 0 && used + 1 + len <= perLine) { used += 1 + len; continue; }
    if (used > 0) lines++;
    while (len > perLine) { lines++; len -= perLine; }
    used = len;
  }
  return lines;
}

/** Pure: the height a note of these blocks draws at width `w`. */
export function estimateNoteHeight(blocks: readonly NoteBlockOutline[], w: number): number {
  const inner = Math.max(48, w - 2 * NOTE_INSET);
  const perLine = Math.max(4, Math.floor(inner / (FONT * GLYPH_EM)));
  let lines = 0;
  let px = 0;
  for (const b of blocks) {
    const text = String(b.text ?? '').replace(/\*\*|[*`]/g, '');
    switch (b.kind) {
      case 'heading':
        lines += wrappedLines(text, Math.max(3, Math.floor(perLine / HEADING_SCALE))) * HEADING_LINES;
        break;
      case 'list':
        lines += wrappedLines(text, Math.max(4, perLine - 3));
        break;
      case 'table':
        lines += Math.max(1, b.rows ?? 1) * TABLE_ROW_LINES;
        break;
      case 'image':
        px += b.h && b.h > 0 ? b.h : inner * 0.6;
        break;
      case 'divider':
        lines += 1;
        break;
      default:
        lines += wrappedLines(text, perLine);
    }
  }
  return Math.ceil(lines * FONT * LINE_EM + px + blocks.length * BLOCK_MARGIN + NOTE_PAD);
}

/** The outline of a note model's children, for `estimateNoteHeight`. */
export function outlineOf(model: unknown): NoteBlockOutline[] {
  const kids = ((model as { children?: unknown[] })?.children ?? []) as Array<{
    flavour?: string;
    props?: Record<string, unknown>;
    text?: { toString(): string };
  }>;
  return kids.map((k) => {
    const props = k.props ?? {};
    const text = String(k.text?.toString?.() ?? (props.text as { toString?(): string } | undefined)?.toString?.() ?? '');
    switch (k.flavour) {
      case 'affine:paragraph':
        return { kind: /^h[1-6]$/.test(String(props.type ?? '')) ? 'heading' : 'text', text };
      case 'affine:list':
        return { kind: 'list', text };
      case 'affine:table':
        return { kind: 'table', rows: Object.keys((props.rows as object) ?? {}).length };
      case 'affine:divider':
        return { kind: 'divider' };
      case 'affine:image': {
        const h = Number(props.height);
        return { kind: 'image', h: Number.isFinite(h) && h > 0 ? h : undefined };
      }
      default:
        return { kind: 'other', text };
    }
  });
}

/**
 * The note's height as drawn, in model units, when it is on screen. `null`
 * when it is not rendered (off screen, not painted yet, or no DOM at all).
 */
export function renderedNoteHeight(id: string, w: number): number | null {
  if (typeof document === 'undefined' || !id || w <= 0) return null;
  // Open on a phone, the page is drawn at the phone's width, not the model's
  // (document-focus `reflow`): its drawn height says nothing about the board.
  if (document.body?.dataset.docReflow === id) return null;
  const el = document.querySelector(`affine-edgeless-note[data-block-id="${id}"]`);
  const r = el?.getBoundingClientRect();
  if (!r || r.width <= 1 || r.height <= 1) return null;
  // Scale from the WIDTH: it is fixed by the model, so this is zoom × scale.
  return Math.round(r.height / (r.width / w));
}

/** A note's true height: drawn if on screen, else estimated; never below stored. */
export function noteHeight(model: unknown, box: { w: number; h: number }): number {
  const props = (model as { props?: { edgeless?: { collapse?: boolean } } })?.props;
  // A note someone sized by hand clips its text at the stored height.
  if (props?.edgeless?.collapse) return box.h;
  const id = String((model as { id?: string })?.id ?? '');
  const drawn = renderedNoteHeight(id, box.w);
  if (drawn !== null) return Math.max(box.h, drawn);
  return Math.max(box.h, estimateNoteHeight(outlineOf(model), box.w));
}
