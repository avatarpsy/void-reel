/**
 * ── A SCREENSHOT OF A BOARD THAT IS NOT BEING LAID OUT ──────────────────────
 *
 * Module 2 of the Creator Course, measured: `board_screenshot` on a board tab
 * in a background window failed with "drawImage … canvas element with a width
 * or height of 0", notes reported their stored height (100), and after a
 * couple of failures the tab stopped answering every tool.
 *
 * Three separate things were going on, and each has its own guard here:
 *
 *   NO LAYOUT AT ALL. A board whose frame has no size (a hidden pane, a
 *   collapsed iframe) has a 0x0 viewport. Framing the subjects in it computes a
 *   zoom of 0/0, and putting the user's view back afterwards wrote NaN into the
 *   viewport: every later tool that reads it (placement, "show what was made")
 *   worked from NaN. `layoutProblem` refuses up front, with a sentence, and
 *   `usableBox` keeps a degenerate box from ever being restored.
 *
 *   NO ANIMATION FRAMES. A background window runs no `requestAnimationFrame`,
 *   and BlockSuite does two things only on a frame: it first-renders blocks
 *   (`scheduleUpdateChildren`) and it un-hides blocks that came into view
 *   (`_refreshViewport`). A hidden block has `visibility: hidden` and
 *   `contain: size`, so html2canvas measures it at nothing. `wakeSubjects`
 *   does both of those things directly for the blocks being photographed.
 *
 *   FULL-RESOLUTION WORK FOR A SMALL PICTURE. html2canvas renders at
 *   `devicePixelRatio`, not at the picture's scale, and BlockSuite's surface
 *   export sizes its canvas the same way. A whole-board capture of an 18k-unit
 *   board asked for a surface canvas of ~22,000 px across, which is what hung
 *   the tab. `withRenderScale` makes both render at the scale the picture is
 *   actually taken at, and `capScale` bounds the picture itself.
 */

/** Below this, a box has no size worth drawing (and dividing by). */
const MIN_SIDE = 2;

export interface LayoutFacts {
  /** The frame's own viewport. 0 when the iframe is display:none or collapsed. */
  innerWidth: number;
  innerHeight: number;
  /** The editor host's box on the page. */
  hostWidth: number;
  hostHeight: number;
}

/**
 * Why this board cannot be drawn right now, or null when it can.
 *
 * Deliberately NOT `document.hidden`: a board in a background window still has
 * layout, and `wakeSubjects` gets it drawn. Only "nothing has a size" is final.
 */
export function layoutProblem(f: LayoutFacts): string | null {
  const sized = (w: number, h: number) => Number.isFinite(w) && Number.isFinite(h) && w >= MIN_SIDE && h >= MIN_SIDE;
  if (sized(f.innerWidth, f.innerHeight) && sized(f.hostWidth, f.hostHeight)) return null;
  return 'The board is not laid out right now (its pane or tab is hidden, or has no size), '
    + 'so it cannot be drawn. Nothing was changed. Open the board on screen and try again; '
    + 'board_canvas_read and board_map work without a picture.';
}

/** A box that can be framed and restored: finite, with a real width and height. */
export function usableBox(b: { x: number; y: number; w: number; h: number } | null | undefined): boolean {
  return !!b && [b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w >= MIN_SIDE && b.h >= MIN_SIDE;
}

/** The biggest picture one capture may make, in pixels (about 4000 x 4000). */
export const MAX_PICTURE_PIXELS = 16_000_000;
/** The smallest scale worth drawing at. Below it nothing in the picture is anything. */
export const MIN_SCALE = 0.02;

/**
 * Image pixels per model unit for a box: long edge near `maxEdge`, never above
 * 2, never more than `MAX_PICTURE_PIXELS` in all. Null when even `MIN_SCALE`
 * would be too many pixels; that board is too big for one picture.
 */
export function capScale(box: { w: number; h: number }, maxEdge: number, floor = 0.2): number | null {
  const longEdge = Math.max(box.w, box.h, 1);
  let scale = Math.min(2, Math.max(floor, maxEdge / longEdge));
  const area = Math.max(1, (box.w + 10) * (box.h + 10));
  const byPixels = Math.sqrt(MAX_PICTURE_PIXELS / area);
  if (byPixels < scale) scale = byPixels;
  return scale >= MIN_SCALE ? scale : null;
}

interface ViewportElementLike {
  _pendingChildrenUpdates?: Array<{ resolve?: () => void }>;
  setBlocksActive?: (ids: string[]) => void;
  _hideOutsideAndNoSelectedBlock?: () => void;
}

/**
 * Get these blocks drawn now, without waiting for an animation frame.
 *
 * Both calls are BlockSuite's own (`GfxViewportElement`): resolving the queued
 * first renders is what its frame-paced scheduler does two at a time, and
 * `setBlocksActive` is what its viewport refresh does for blocks that came into
 * view. In a visible tab both have usually happened already and this changes
 * nothing.
 */
export function wakeSubjects(host: ParentNode | null | undefined, ids: string[]): void {
  const vp = host?.querySelector?.('gfx-viewport') as unknown as ViewportElementLike | null;
  if (!vp) return;
  try {
    const queued = vp._pendingChildrenUpdates;
    if (Array.isArray(queued) && queued.length) {
      for (const u of queued.splice(0, queued.length)) u?.resolve?.();
    }
  } catch { /* a scheduler we do not recognise: leave it */ }
  try { vp.setBlocksActive?.(ids); } catch { /* best effort */ }
}

/** Put BlockSuite's own culling back after a capture woke blocks outside the view. */
export function resleepOutside(host: ParentNode | null | undefined): void {
  const vp = host?.querySelector?.('gfx-viewport') as unknown as ViewportElementLike | null;
  try { vp?._hideOutsideAndNoSelectedBlock?.(); } catch { /* best effort */ }
}

/**
 * Run `work` with `window.devicePixelRatio` reading `scale`, then put it back.
 *
 * html2canvas takes its resolution from `devicePixelRatio` (BlockSuite passes
 * it no `scale`), and so does the surface's `getCanvasByBound`. Rendering a
 * block at 2x to draw it into a picture at 0.3x was most of the cost of a
 * capture, and on a big board it was the hang. If the property cannot be
 * overridden here, the work runs as before.
 *
 * ONE OVERRIDE AT A TIME, AND IT CAN ALWAYS BE TAKEN BACK. The real descriptor
 * is saved once, by the first override, and `restoreRenderScale` puts it back
 * whoever is holding it. A render that never finishes never reaches its own
 * `finally`, so without that the page would keep the picture's ratio for good
 * (the abandoned-capture cleanup in `screenshot.ts` calls it). Each override
 * takes a ticket, and a late `finally` from an abandoned render does not undo
 * a newer capture's override.
 */
let realRatio: { desc: PropertyDescriptor | undefined } | null = null;
let ticket = 0;

export function restoreRenderScale(): void {
  if (!realRatio) return;
  const w = window as unknown as Record<string, unknown>;
  try {
    if (realRatio.desc) Object.defineProperty(w, 'devicePixelRatio', realRatio.desc);
    else delete w.devicePixelRatio;
  } catch { /* leave it */ }
  realRatio = null;
  ticket++;
}

export async function withRenderScale<T>(scale: number, work: () => Promise<T>): Promise<T> {
  const w = typeof window === 'undefined' ? null : (window as unknown as Record<string, unknown>);
  if (!w || !(scale > 0) || !Number.isFinite(scale)) return work();
  const saved = realRatio ?? { desc: Object.getOwnPropertyDescriptor(w, 'devicePixelRatio') };
  let mine = -1;
  try {
    Object.defineProperty(w, 'devicePixelRatio', { configurable: true, get: () => scale });
    if ((w as { devicePixelRatio?: number }).devicePixelRatio === scale) {
      realRatio = saved;
      mine = ++ticket;
    }
  } catch { /* not overridable: render at the device's ratio */ }
  try {
    return await work();
  } finally {
    if (mine === ticket) restoreRenderScale();
  }
}

/** An element's box on the page has a size. */
export function hasBox(el: Element | null | undefined): boolean {
  if (!el || typeof (el as HTMLElement).getBoundingClientRect !== 'function') return false;
  const r = (el as HTMLElement).getBoundingClientRect();
  return r.width >= 1 && r.height >= 1;
}

/** A canvas html2canvas or BlockSuite handed back that can be drawn from. */
export function drawable(c: { width: number; height: number } | null | undefined): boolean {
  return !!c && c.width >= 1 && c.height >= 1;
}
