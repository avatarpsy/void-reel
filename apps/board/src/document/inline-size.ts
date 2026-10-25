/**
 * AN INLINE TYPE SIZE THAT LIVES ON THE CANVAS — `[92 million]{size=40}`.
 *
 * ══════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS (25 Oct 2026)
 * ══════════════════════════════════════════════════════════════════════════
 * BlockSuite has no inline font size, so `size=` was dropped the moment a
 * document landed on the board. The founder's ebook opened with a 40pt
 * "92 million" in pink; its first export straight from markdown had it, and
 * every export from the board afterwards set it at body size in pink — the
 * colour is a native attribute and survived, the size is not and did not.
 *
 * So the size now rides as an inline attribute of its own, `vsSize` (points,
 * as in the file), carried in and out by `inline-marks.ts` exactly as colour
 * is. Yjs stores any attribute on a text delta; what BlockSuite does NOT do is
 * keep or draw one it has no schema for — its inline editor parses attributes
 * through a zod schema built from its registered specs, and strips the rest
 * when it renders and when a user types inside the run.
 *
 * `inline-size-view.ts` teaches the board's inline manager about it, once, when the
 * editor is created: the schema keeps `vsSize`, and the renderer wraps a sized
 * run in a span at the same size relative to the page's body that the PDF uses
 * relative to its own. One attribute, drawn on the canvas and set in the file.
 */
/** The delta attribute. Points, the unit the document's `size=` is written in. */
export const INLINE_SIZE_ATTR = 'vsSize';

/** A size worth keeping: the same clamp `blocks.ts` applies to `size=`. */
export function inlineSize(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(200, Math.max(4, Math.round(n * 10) / 10));
}
