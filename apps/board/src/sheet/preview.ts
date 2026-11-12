/**
 * Which columns the sheet's card on the canvas shows, and how wide.
 *
 * The card used to take columns at their full grid width until ~960px were
 * used, so a calendar showed its first five and a column the agent had just
 * added ("Why it works", QA 30 Oct) could only be seen through "Open sheet".
 * Now wide columns give up width first, so up to nine fit, and the card says
 * how many are left out.
 */
import { decodeMediaRef, isMediaRef } from '../board/media-ref';
import { cellMedia, type CellValue, type ShotPicture } from './sheet-data';

/**
 * What the card draws for a plain media cell: its pictures, clips and sound, read
 * the way the full grid reads them (a link or a board media reference per line).
 * It drew the raw link text, so only "Open sheet" showed the picture (A6, 12 Nov).
 */
export function previewMedia(value: unknown): ShotPicture[] {
  return cellMedia(value as CellValue, (v) => (isMediaRef(v) ? decodeMediaRef(v)?.src ?? '' : /^https?:\/\//i.test(v) ? v : ''));
}

/** Narrowest a preview column gets: a date or a short status still reads. */
export const PREVIEW_MIN_W = 96;
/** Widest: a long text column must not eat the card. */
export const PREVIEW_MAX_W = 240;

export function previewColumns<T extends { width: number }>(
  cols: readonly T[],
  avail: number,
): { shown: Array<{ col: T; w: number }>; more: number } {
  const n = Math.min(cols.length, Math.max(0, Math.floor(avail / PREVIEW_MIN_W)));
  const want = cols.slice(0, n).map(c => Math.max(PREVIEW_MIN_W, Math.min(c.width || 120, PREVIEW_MAX_W)));
  // Lower one cap over every column until they fit: the widest give way first.
  let cap = PREVIEW_MAX_W;
  const total = (t: number) => want.reduce((s, w) => s + Math.min(w, t), 0);
  while (cap > PREVIEW_MIN_W && total(cap) > avail) cap -= 4;
  cap = Math.max(cap, PREVIEW_MIN_W);
  return {
    shown: want.map((w, i) => ({ col: cols[i], w: Math.min(w, cap) })),
    more: cols.length - n,
  };
}
