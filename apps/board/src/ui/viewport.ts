/**
 * Framing the board, in one place.
 *
 * WHY IT IS SHARED: the callers that want "show me the whole storyboard" — the
 * Fit button and the agent after a structural edit — each used to compute their
 * own padding, and the RPC's copy kept a HARDCODED left inset while the
 * toolbar's measured the panel. The result was that the agent laying out a
 * storyboard put shot 1 underneath the media panel, where the user could not
 * see the thing that had just been made for them.
 *
 * The inset is MEASURED, never a constant: the panel collapses and is
 * user-resizable, so any fixed number is wrong most of the time — either a dead
 * gutter or a hidden shot.
 *
 * EVERY CALLER HERE IS DRIVEN BY CONTENT, NEVER BY CHROME. The asset panel used
 * to fit the board when it was collapsed or dragged; it no longer does anything
 * to the viewport at all. Moving someone's framing because they put a panel away
 * is the fastest way to make a canvas feel unreliable — see `setCollapsed` in
 * `asset-panel.ts`. Do not add a chrome-driven caller back.
 */

import { frameOffset, onPaneShift } from '@openreel/asset-browser';

import { NARROW_PANE } from './focus-lock';

interface BoardViewport {
  centerX: number;
  centerY: number;
  zoom: number;
  width: number;
  height?: number;
  setCenter(centerX: number, centerY: number, forceUpdate?: boolean): void;
  setViewport?(zoom: number, center: [number, number], smooth?: boolean): void;
  onResize(): void;
  /**
   * `setRect(left, top, width, height)` — the public way to make the viewport's
   * box current AND emit `sizeUpdated` in the same call. Optional so a
   * BlockSuite upgrade that removes it falls back to `onResize` rather than
   * breaking the build; measured against 0.22.4, where it exists.
   */
  setRect?(left: number, top: number, width: number, height: number): void;
  /**
   * Frame ONE bound. `fitToScreen` frames everything, which is the wrong verb
   * for opening a single document. Optional in the same spirit as `setRect`:
   * present in 0.22.4, and `focusOnBounds` falls back to centring if a later
   * version renames it, which is worse but never broken.
   */
  setViewportByBound?(
    bound: { x: number; y: number; w: number; h: number },
    padding?: [number, number, number, number],
    smooth?: boolean,
  ): void;
  /**
   * BlockSuite CACHES the container's box, and clears the cache in exactly one
   * place: the first line of its own ResizeObserver callback
   * (`Viewport.setShellElement`). Ours can be delivered first — it is, on this
   * board, because the editor's shell is registered during an async lit render
   * that happens after `installViewportAnchor` runs — and then every size the
   * viewport reports is one resize out of date.
   *
   * That is the whole of the 200ms glitch: the correction below was computed
   * and applied against a stale width, so the board was drawn 210px off until
   * BlockSuite's debounce caught up and redrew it. Clearing the cache first is
   * not a workaround for the cache; it is doing the same thing BlockSuite does,
   * in the callback that got there first.
   *
   * Declared optional so a BlockSuite upgrade that renames or removes these
   * cannot break the build — `refreshBox` below falls back to the old
   * (correct-but-late) behaviour if the reset does not take.
   */
  _cachedBoundingClientRect?: DOMRect | null;
  _cachedOffsetWidth?: number | null;
}

/** The editor root, or null before it mounts. */
function edgelessRoot():
  | (Element & { gfx?: { fitToScreen(o: unknown): void; viewport?: BoardViewport } })
  | null {
  return document.querySelector('affine-edgeless-root') as never;
}

/**
 * THE BOARD DOES NOT MOVE WHEN THE WINDOW AROUND IT CHANGES SIZE.
 *
 * The board's own chrome floats over the canvas, so collapsing the asset panel
 * cannot move anything. But this app is an IFRAME inside the studio shell, and
 * collapsing the agent chat hands that iframe ~380 more pixels — a real
 * container resize. BlockSuite's viewport keeps its CENTRE across one, so the
 * container grows on the right and the whole storyboard slides right by half
 * the growth. From the user's side that is indistinguishable from the board
 * having jumped: they closed a chat panel and their shots moved.
 *
 * So cancel it. When the container's centre moves `dx` on screen, move the
 * viewport centre by `dx / zoom` in model units and the two exactly annul:
 * a point at model x sits at `(x - centerX) * zoom + containerCentre`, so
 * holding that expression constant is the whole trick. The board gains the
 * space on the side it appeared, and nothing the user was looking at moves.
 *
 * Same rule, same derivation as `useCenterShift` in `@openreel/ui`, which the
 * video and image editors use for their own surfaces.
 *
 * AND IT HAS TO LAND ON THE SAME FRAME, which is the harder half.
 *
 * Correcting the centre alone left the board visibly jumping ~210px and
 * snapping back a fifth of a second later — worse than the drift it fixed,
 * because a glitch reads as broken where a slow drift only reads as odd.
 * Frame-by-frame, the CENTRE was already right on frame 0 and the picture only
 * moved on frame 13: BlockSuite debounces its resize pipeline by 200ms
 * (`Viewport._setupResizeObserver`), and the renderer repositions on
 * `sizeUpdated`, which only `_completeResize` emits at the END of that debounce.
 * So for thirteen frames the board was drawn with a corrected centre and a
 * stale width.
 *
 * `setRect` is the public way to say "this is the size now" and emits
 * `sizeUpdated` itself, so the renderer acts while we are still inside the
 * ResizeObserver callback — before the browser paints. The 200ms debounce then
 * completes against a viewport that is already correct and changes nothing.
 *
 * Returns a disposer.
 */
/**
 * THE OUTER FRAME MOVING — which this file's own anchor cannot see.
 *
 * `installViewportAnchor` below corrects for the container's centre moving
 * WITHIN this document, and that is right when the board's own chrome resizes
 * it. It is wrong for the studio shell collapsing the agent chat, because from
 * in here that reads as the centre moving RIGHT (+108) at the moment it moves
 * LEFT (-108) on screen — measured, it doubled the drift to 216px instead of
 * cancelling it. Only the parent knows which edge moved, so the parent says so
 * and this applies it.
 *
 * ── THE ARITHMETIC, AND WHY IT ADDS `dx` ────────────────────────────────────
 * A point at model x sits at `(x - centerX) * zoom + containerCentreOnPage`,
 * and `containerCentreOnPage = frameLeft + width / 2`. Holding it still means
 * moving centerX by the container centre's movement ON PAGE, over zoom.
 *
 * That movement has two parts, and the two mechanisms split them exactly:
 *   • the WIDTH growing moves the centre `+Δwidth / 2` — `installViewportAnchor`
 *     already measures that from inside and applies it;
 *   • the LEFT EDGE moving contributes `dx`, which is invisible from inside.
 * So this adds `dx` on top, and the pair land on the true total.
 *
 * Measured on a 216px drawer: the anchor contributes +108, this contributes
 * -216, total -108 — exactly the on-page centre movement, and the board holds
 * still. Subtracting here instead (the obvious-looking sign) put centerX at
 * +324 and moved the board 432px, twice as far as doing nothing at all.
 */
export function installPaneShift(): () => void {
  return onPaneShift((dx) => {
    const vp = edgelessRoot()?.gfx?.viewport;
    if (!vp || !vp.zoom) return;
    vp.setCenter(vp.centerX + dx / vp.zoom, vp.centerY, true);
  });
}

export function installViewportAnchor(el: HTMLElement): () => void {
  let prev: { cx: number; cy: number } | null = null;

  const measure = () => {
    const r = el.getBoundingClientRect();
    // A hidden container measures 0×0 at the origin; treating that as a move
    // would fire a huge bogus correction and another one on the way back.
    if (r.width === 0 && r.height === 0) return;
    // On the PAGE, not just in this document: a panel opening beside the frame
    // (left or right, inside or outside it) is one measurement, taken in the
    // same frame as the resize. The parent's pane-shift message landed a frame
    // late and flashed the board 290px; `onPaneShift` now stays quiet whenever
    // this works (see `frameOffset` in @openreel/asset-browser).
    const off = frameOffset() ?? { left: 0, top: 0 };
    const cx = off.left + r.left + r.width / 2;
    const cy = off.top + r.top + r.height / 2;
    const before = prev;
    prev = { cx, cy };
    // The first measurement only establishes the baseline — the board is free
    // to frame itself however it likes on open.
    if (!before) return;
    const dx = cx - before.cx;
    const dy = cy - before.cy;
    if (dx === 0 && dy === 0) return;
    const vp = edgelessRoot()?.gfx?.viewport;
    if (!vp || !vp.zoom) return;
    // Read the pre-correction centre BEFORE anything below mutates it.
    const cx0 = vp.centerX;
    const cy0 = vp.centerY;
    const zoom = vp.zoom;

    // 1. Make the viewport's idea of its own size current — see the interface.
    vp._cachedBoundingClientRect = null;
    vp._cachedOffsetWidth = null;
    // 2. TELL the viewport its new box rather than asking it to go and look.
    //
    //    This used to call `vp.onResize()`, which is what BlockSuite's own
    //    observer calls — and measured, it left the viewport exactly ONE resize
    //    behind: with the container at 1442px the viewport still reported 1226,
    //    so the correction in step 3 was computed against a stale width and the
    //    board drifted by the full panel width (216px) every time the agent
    //    chat was collapsed. Clearing the caches above is not enough on its own
    //    because `onResize` routes through the same debounced pipeline
    //    (`_setupResizeObserver` → `_completeResize`) that runs 200ms later.
    //
    //    `setRect` is the public "this is the size now": it writes the box and
    //    emits `sizeUpdated` synchronously, so the renderer repositions while we
    //    are still inside the ResizeObserver callback, before the browser
    //    paints. It is idempotent, so BlockSuite's own debounced handler
    //    arriving afterwards finds nothing left to change.
    //
    //    (The file's own comment already described using `setRect` for exactly
    //    this reason; the code called `onResize` instead. They now agree.)
    if (typeof vp.setRect === 'function') {
      vp.setRect(r.left, r.top, r.width, r.height);
    } else {
      vp.onResize();
    }
    // 3. Anchor: cancel the container centre's movement, so the point the user
    //    was looking at is under the same pixel it was a frame ago.
    vp.setCenter(cx0 + dx / zoom, cy0 + dy / zoom, true);
  };

  measure();
  const ro = new ResizeObserver(measure);
  ro.observe(el);
  // A ResizeObserver fires when the element's own box changes, not when it
  // merely moves; the window listener covers the rest.
  window.addEventListener('resize', measure);
  return () => {
    ro.disconnect();
    window.removeEventListener('resize', measure);
  };
}

/** How much of the canvas our own chrome is covering on the left. */
export function leftInset(): number {
  const panel = document.querySelector<HTMLElement>('.vs-assets');
  if (!panel) return 24;
  return panel.getBoundingClientRect().width + 24;
}

type Box = { x: number; y: number; w: number; h: number };

/** Fit never zooms in past this: one note on its own is shown at 100%. */
export const FIT_MAX_ZOOM = 1;
/** BlockSuite's own floor. */
const FIT_MIN_ZOOM = 0.1;

/**
 * Zoom and centre that put `bounds` inside the view, inset by `pad` (screen px).
 *
 * Pure, so the maths is tested directly. BlockSuite's `fitToScreen` subtracts a
 * fixed 100px on top of the padding it is given, so with our 110px insets the
 * board kept about 320px of air top and bottom and the work sat small in the
 * middle (QA 29 Oct).
 */
export function fitViewport(
  bounds: Box,
  view: { width: number; height: number },
  pad: { top: number; right: number; bottom: number; left: number },
  maxZoom = FIT_MAX_ZOOM,
): { zoom: number; centerX: number; centerY: number } {
  const availW = Math.max(1, view.width - pad.left - pad.right);
  const availH = Math.max(1, view.height - pad.top - pad.bottom);
  const raw = Math.min(availW / Math.max(1, bounds.w), availH / Math.max(1, bounds.h));
  const zoom = Math.max(FIT_MIN_ZOOM, Math.min(maxZoom, raw));
  // The content's middle lands on the middle of the padded area, not of the view.
  return {
    zoom,
    centerX: bounds.x + bounds.w / 2 - (pad.left - pad.right) / (2 * zoom),
    centerY: bounds.y + bounds.h / 2 - (pad.top - pad.bottom) / (2 * zoom),
  };
}

/** The box around everything on the canvas, or null on an empty board. */
export function contentBounds(gfx: { gfxElements?: Array<{ xywh?: string }> } | undefined): Box | null {
  let out: Box | null = null;
  for (const el of gfx?.gfxElements ?? []) {
    let b: number[];
    try { b = JSON.parse(String(el.xywh)); } catch { continue; }
    const [x, y, w, h] = b;
    if (![x, y, w, h].every(Number.isFinite)) continue;
    if (!out) { out = { x, y, w, h }; continue; }
    const x0 = Math.min(out.x, x);
    const y0 = Math.min(out.y, y);
    out = {
      x: x0, y: y0,
      w: Math.max(out.x + out.w, x + w) - x0,
      h: Math.max(out.y + out.h, y + h) - y0,
    };
  }
  return out;
}

/** Frame everything on the board, clearing the chrome on every side. */
export function fitBoard(opts: { smooth?: boolean; tight?: boolean } = {}): void {
  const gfx = edgelessRoot()?.gfx as
    | ({ gfxElements?: Array<{ xywh?: string }>; viewport?: BoardViewport }
      & { fitToScreen(o: unknown): void })
    | undefined;
  const vp = gfx?.viewport;
  const bounds = contentBounds(gfx);
  if (vp && bounds && vp.width && vp.height && typeof vp.setViewport === 'function') {
    // Top clears our bar (14 + 44px), bottom the zoom control; the drawing
    // toolbar hides while the pointer is up at the Fit button.
    // `tight`: a view-only board has none of that chrome, and on a phone
    // every pixel of margin is a smaller word.
    const side = vp.width < NARROW_PANE ? 12 : 48;
    const fit = fitViewport(bounds, { width: vp.width, height: vp.height }, opts.tight
      ? { top: 24, right: side, bottom: 24, left: side }
      : { top: 72, right: 48, bottom: 72, left: leftInset() });
    vp.setViewport(fit.zoom, [fit.centerX, fit.centerY], opts.smooth ?? true);
    return;
  }
  gfx?.fitToScreen({
    smooth: opts.smooth ?? true,
    // top / right / bottom / left. The bottom clears AFFiNE's own toolbar and
    // the top clears ours; both sit over the canvas.
    padding: [110, 110, 110, leftInset()],
  });
}

/** Zoom in or out one step around the view's centre (the bar's − and +). */
export function zoomBoardBy(factor: number): void {
  const vp = edgelessRoot()?.gfx?.viewport as
    | (BoardViewport & { smoothZoom?(z: number): void; setZoom?(z: number): void })
    | undefined;
  if (!vp?.zoom) return;
  const next = Math.max(FIT_MIN_ZOOM, Math.min(6, vp.zoom * factor));
  if (typeof vp.smoothZoom === 'function') vp.smoothZoom(next);
  else vp.setZoom?.(next);
}

/**
 * Frame the board ONLY if something is off-screen or under our chrome.
 *
 * Called after shots are created. Fitting unconditionally would yank the
 * viewport out from under someone who had deliberately zoomed into scene 4 and
 * asked for one more shot at the end; never fitting leaves the agent drafting a
 * storyboard the user cannot see — and, because the asset panel covers the left
 * of the canvas, the shot most likely to be hidden is scene 1.
 *
 * So: only when the new work is not already visible, which is the case a person
 * would describe as "it should have scrolled".
 */
export function ensureVisible(bounds: { x: number; y: number; w: number; h: number }): void {
  const gfx = edgelessRoot()?.gfx as
    | { viewport?: { viewportBounds?: { x: number; y: number; w: number; h: number }; zoom?: number } }
    | undefined;
  const vb = gfx?.viewport?.viewportBounds;
  if (!vb) { fitBoard(); return; }

  // The chrome sits OVER the canvas, so the genuinely visible region is inset
  // by the panel on the left. Converted to model units via the current zoom.
  const zoom = gfx?.viewport?.zoom || 1;
  const visible = {
    left: vb.x + leftInset() / zoom,
    right: vb.x + vb.w - 24 / zoom,
    top: vb.y + 70 / zoom,
    bottom: vb.y + vb.h - 90 / zoom,
  };

  const inside =
    bounds.x >= visible.left
    && bounds.x + bounds.w <= visible.right
    && bounds.y >= visible.top
    && bounds.y + bounds.h <= visible.bottom;
  if (!inside) fitBoard();
}

/**
 * Frame ONE thing, filling the pane — how a document is opened.
 *
 * `fitBoard` frames the whole canvas, which is the right verb for "show me my
 * work" and the wrong one for "open this document": the document would end up
 * one object among many, at whatever zoom the rest of the board dictates.
 *
 * The padding is asymmetric on purpose. The focus bar floats over the top of
 * the canvas, so the top inset clears it; the left inset is zero because focus
 * mode hides the asset panel, which is what `leftInset` exists to clear.
 */
export function focusOnBounds(
  bounds: { x: number; y: number; w: number; h: number },
  opts: { smooth?: boolean } = {},
): void {
  const viewport = edgelessRoot()?.gfx?.viewport;
  if (!viewport) return;
  if (typeof viewport.setViewportByBound === 'function') {
    viewport.setViewportByBound(bounds, [72, 48, 48, 48], opts.smooth ?? true);
    return;
  }
  // Fallback: centre on it and leave the zoom alone. Not the same thing, but a
  // document the user can see beats a build that does not compile.
  viewport.setCenter(bounds.x + bounds.w / 2, bounds.y + bounds.h / 2);
}

/**
 * ── OPEN A PAGE THE WAY WORD DOES (founder, 22 Oct 2026) ───────────────────
 * "When users open any doc in focus, it's not zooming enough … like how a
 * Microsoft doc would appear." `focusOnBounds` fitted the WHOLE document, so a
 * three-page brief opened at ~40% with 6px text. A word processor opens at the
 * top of the page, at 100% (the page's own width), and only shrinks to fit the
 * width when the window is narrower than the page. Scrolling does the rest —
 * `focus-lock.ts` already makes the canvas scroll like a page.
 */
export function focusOnPage(
  bounds: { x: number; y: number; w: number; h: number },
  opts: {
    smooth?: boolean;
    /**
     * Keep this point of the page (board y) at this height on screen (pixels
     * from the viewport's top): a double-click on a word opens the page with
     * that word where it was, not with the page's top. Never higher up the
     * page than its top under the bar.
     */
    anchor?: { modelY: number; viewY: number };
  } = {},
): () => void {
  const viewport = edgelessRoot()?.gfx?.viewport;
  if (!viewport) return () => {};
  /**
   * ── AND BACK TO THE BOARD AS IT WAS (founder, 22 Oct 2026) ───────────────
   * Leaving a page left the board wherever the page had been scrolled. A
   * screenplay read to its end is 16,000 units tall in focus and 860 as a card,
   * so the board came back 12,000 units below everything on it — an empty
   * canvas, "stuck". Leaving now returns to the view the page was opened from.
   */
  const was = { zoom: viewport.zoom, x: viewport.centerX, y: viewport.centerY };
  const back = () => {
    const vp = edgelessRoot()?.gfx?.viewport;
    if (!vp || !was.zoom) return;
    if (typeof vp.setViewport === 'function') vp.setViewport(was.zoom, [was.x, was.y], false);
    else vp.setCenter(was.x, was.y);
  };
  const width = viewport.width || 0;
  const height = viewport.height || 0;
  if (!width || !height || !bounds.w || typeof viewport.setViewport !== 'function') {
    focusOnBounds(bounds, opts);
    return back;
  }
  const SIDE = width < NARROW_PANE ? 16 : 48, TOP = 72; // the same insets as focus-lock's PAD
  const zoom = Math.max(0.3, Math.min(1, (width - 2 * SIDE) / bounds.w));
  // Page top just under the focus bar; centred across.
  const centerX = bounds.x + bounds.w / 2;
  const topY = bounds.y + (height / 2 - TOP) / zoom;
  const centerY = opts.anchor
    ? Math.max(topY, opts.anchor.modelY + (height / 2 - opts.anchor.viewY) / zoom)
    : topY;
  viewport.setViewport(zoom, [centerX, centerY], opts.smooth ?? true);
  return back;
}

/**
 * ── THE CARET STAYS ON SCREEN (founder, 22 Oct 2026) ────────────────────────
 * The document is a note on a canvas, so moving the caret with the keyboard
 * never scrolled anything: past the bottom of the window you typed blind and
 * reached for the mouse. Word keeps the caret in view with a little room; so
 * does this. Called on every selection change while a document is in focus.
 */
export function keepCaretInView(doc: Document, margin = 64): void {
  const viewport = edgelessRoot()?.gfx?.viewport;
  const sel = doc.getSelection?.();
  if (!viewport || !viewport.zoom || !sel || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const node = range.endContainer;
  const el = (node.nodeType === 1 ? node : node.parentElement) as Element | null;
  /**
   * Only a caret IN A LINE of text is followed. A click in the gap between two
   * paragraphs used to leave the selection on the note's background element —
   * 1820px tall, no caret box — and measuring that "caret" scrolled the page a
   * whole screen under the person's mouse (22 Oct 2026, measured: centre
   * 403 → 1354). Anything that is not a caret in a line is left alone.
   */
  // A document's lines are inline roots; the screenplay's are CodeMirror lines.
  if (!el?.closest('[data-v-root], .cm-line')) return;
  let rect: DOMRect | null = null;
  const rects = range.getClientRects();
  if (rects.length) rect = rects[rects.length - 1] ?? null;
  if (!rect || (!rect.width && !rect.height)) {
    // A caret on an empty line has no rect of its own: use that LINE's box.
    rect = el.closest('v-line, .cm-line')?.getBoundingClientRect() ?? null;
  }
  if (!rect || (!rect.width && !rect.height)) return;
  const host = (edgelessRoot() as HTMLElement | null)?.getBoundingClientRect();
  if (!host) return;
  const top = host.top + 72; // under the focus bar
  const bottom = host.bottom;
  let dy = 0;
  if (rect.bottom > bottom - margin) dy = rect.bottom - (bottom - margin);
  else if (rect.top < top + margin / 2) dy = rect.top - (top + margin / 2);
  if (Math.abs(dy) < 1) return;
  viewport.setCenter(viewport.centerX, viewport.centerY + dy / viewport.zoom, true);
}

/**
 * Ctrl/⌘ + = / − / 0 on a page in focus — ONE handler for a document and the
 * screenplay, so both answer the same keys the same way. 0 is the size the page
 * opened at (`focusOnPage`). True when the key was a zoom key and was handled.
 */
export function handleFocusZoomKey(
  ev: KeyboardEvent,
  pageBounds: () => { x: number; y: number; w: number; h: number } | null,
): boolean {
  if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return false;
  if (!['=', '+', '-', '_', '0'].includes(ev.key)) return false;
  const vp = edgelessRoot()?.gfx?.viewport as (BoardViewport & { setZoom?(z: number): void }) | undefined;
  if (!vp?.setZoom) return false;
  ev.preventDefault();
  if (ev.key === '0') {
    const b = pageBounds();
    if (b) focusOnPage(b, { smooth: false });
    return true;
  }
  vp.setZoom(ev.key === '-' || ev.key === '_' ? vp.zoom / 1.1 : vp.zoom * 1.1);
  return true;
}

