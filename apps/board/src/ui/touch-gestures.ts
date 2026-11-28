/**
 * Touch on the board: one finger moves around, two fingers pan and pinch.
 *
 * ── WHY THIS EXISTS (23 Nov 2026, "the board feels unusable on mobile web") ──
 * Measured at 390×844 with touch on, BlockSuite's own touch handling did this:
 *
 *   • ONE FINGER on empty canvas drew a selection box. The board did not move,
 *     so on a phone there was no way to get anywhere except pinching.
 *   • TWO FINGERS jumped. A parallel 20px drag moved the view ~150 model px and
 *     changed the zoom by a quarter. `DualDragControllerBase` updates ONE
 *     pointer per move event and pairs it with the OTHER pointer's last state,
 *     whose `delta` is from the previous event, so `PinchController` divides a
 *     fresh distance by a stale one. Both `pan` and `pinch` also fire on the
 *     same move, and pan is scaled by 0.25.
 *
 * ── AND WHY IT GREW (25 Nov 2026, "drag up down pinch all that must work
 *    seamlessly … make the UX pro from get go") ──
 *   • An open DOCUMENT scrolls by moving the canvas (see focus-lock.ts). A
 *     finger on its text counted as "use the text directly", so a drag selected
 *     words and a phone could not scroll a document at all. Text is now like
 *     the canvas: drag scrolls, tap places the caret, hold selects.
 *   • A pan stopped dead the moment the finger lifted. It now glides on.
 *   • There was no way to move a card without first tapping it, and no box
 *     select. HOLD does both, the way every phone canvas works.
 *
 * So touch is handled here and BlockSuite never sees a touch MOVE that we use:
 *
 *   one finger drag, canvas / unselected card / text → pan (glides on release)
 *   one finger drag inside a scrolling panel          → scrolls that panel
 *   one finger on the current selection               → BlockSuite (move/resize)
 *   one finger with a drawing tool                    → BlockSuite (draw)
 *   hold still ~0.5 s, then drag                      → BlockSuite: moves the
 *                                                       card held, box-selects
 *                                                       on empty canvas, selects
 *                                                       text in a document
 *   two fingers anywhere                              → pan + pinch together
 *   a tap                                             → BlockSuite (select/caret)
 *
 * "Tap or hold, then drag to move" is the phone rule because a storyboard is
 * wall-to-wall cards: if a finger landing on a card moved it, there would be no
 * empty canvas left to pan from, and every scroll would rearrange the film.
 *
 * Pointer DOWN and UP always reach BlockSuite. Only moves are taken. That keeps
 * its click detection whole: a tap still selects or clears, and a finger that
 * travelled is too far from its down point for BlockSuite to call it a click.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';

import type { MountedBoard } from '../blocksuite/editor';

/** Past this, a one-finger touch is a pan and not a tap. */
const SLOP_PX = 6;
/** Held this long without moving, a finger picks up what is under it.
 *  500 ms, iOS's own long press: at 350 ms a finger that rested a moment before
 *  dragging down picked up the card instead of moving the board (28 Nov 2026,
 *  "I'm having a hard time dragging down on mobile"). */
const HOLD_MS = 500;
/** Below this release speed (px/ms) a pan just stops; above it, it glides. */
const FLING_MIN = 0.25;
/** Per-16ms decay of a glide. 0.95 ≈ the feel of a native scroll view. */
const FLING_DECAY = 0.95;

/** Things a finger must be able to use directly, never pan through. Text that
 *  can be written in is NOT here: a drag on it scrolls, a tap still reaches it. */
const NATIVE_TARGET =
  'input, textarea, select, button, a[href], video, audio, ' +
  'edgeless-selected-rect, affine-edgeless-selected-rect, .vs-media-inspector';

type Pt = { x: number; y: number };
type Sample = Pt & { t: number };

const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);

/** The nearest element under `t` (up to `stop`) that actually scrolls. */
function scrollerOf(t: Element, stop: Element | null): HTMLElement | null {
  for (let el: Element | null = t; el && el !== stop; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue;
    const cs = getComputedStyle(el);
    const y = /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
    const x = /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
    if (x || y) return el;
  }
  return null;
}

export function installTouchGestures(board: MountedBoard, container: HTMLElement): () => void {
  const gfx = board.std.get(GfxControllerIdentifier);
  const doc = container.ownerDocument;
  const win = doc.defaultView ?? window;
  const touches = new Map<number, Pt>();

  /**
   * idle    nothing down
   * native  BlockSuite owns this finger (drawing, moving the selection, a hold)
   * pending one finger down, not yet far enough to be a pan
   * pan     one finger panning the canvas
   * scroll  one finger scrolling a panel inside the canvas
   * two     two fingers: pan + pinch
   * settle  a finger lifted out of `two`; wait for the rest, so the view does
   *         not lurch when the remaining finger becomes a one-finger pan
   */
  let mode: 'idle' | 'native' | 'pending' | 'pan' | 'scroll' | 'two' | 'settle' = 'idle';
  let start: Pt | null = null;
  let last: Pt | null = null;
  let lastMid: Pt | null = null;
  let lastDist = 0;
  let scroller: HTMLElement | null = null;
  let samples: Sample[] = [];
  let holdTimer = 0;
  let glide = 0;

  function onCanvas(e: PointerEvent): boolean {
    const t = e.target as Element | null;
    if (!t || !t.closest) return false;
    // Our chrome (bar, assets panel, toasts, empty-state card) is a sibling of
    // the editor, so anything outside editor-host is not the canvas.
    return !!t.closest('editor-host, .affine-edgeless-viewport');
  }

  function fingerOnSelection(e: PointerEvent): boolean {
    const sel = gfx.selection;
    if (!sel || sel.empty) return false;
    const [mx, my] = gfx.viewport.toModelCoordFromClientCoord([e.clientX, e.clientY]);
    const b = sel.selectedBound;
    // A fingertip is not a cursor: give the selection a finger's width of grace.
    const pad = 16 / (gfx.viewport.zoom || 1);
    return mx >= b.x - pad && mx <= b.x + b.w + pad && my >= b.y - pad && my <= b.y + b.h + pad;
  }

  function startTwo(): void {
    const [a, b] = [...touches.values()];
    lastMid = mid(a, b);
    lastDist = Math.max(1, dist(a, b));
    mode = 'two';
  }

  function stopGlide(): void {
    if (glide) win.cancelAnimationFrame(glide);
    glide = 0;
  }

  function clearHold(): void {
    if (holdTimer) win.clearTimeout(holdTimer);
    holdTimer = 0;
  }

  /** A small ring where the finger is: "got it, you are holding this now". */
  function holdRing(p: Pt): void {
    const r = doc.createElement('div');
    r.className = 'vs-touch-hold';
    r.style.left = `${p.x}px`;
    r.style.top = `${p.y}px`;
    doc.body.append(r);
    win.setTimeout(() => r.remove(), 450);
  }

  function moveBy(dx: number, dy: number): void {
    if (mode === 'scroll' && scroller) {
      scroller.scrollLeft -= dx;
      scroller.scrollTop -= dy;
      return;
    }
    const zoom = gfx.viewport.zoom || 1;
    gfx.viewport.applyDeltaCenter(-dx / zoom, -dy / zoom);
  }

  /** Keep going after the finger lifts, slowing like a native scroll view. */
  function fling(kind: 'pan' | 'scroll', el: HTMLElement | null): void {
    const now = performance.now();
    const recent = samples.filter((s) => now - s.t < 100);
    if (recent.length < 2) return;
    const a = recent[0];
    const b = recent[recent.length - 1];
    const dt = Math.max(1, b.t - a.t);
    let vx = (b.x - a.x) / dt;
    let vy = (b.y - a.y) / dt;
    if (Math.hypot(vx, vy) < FLING_MIN) return;
    let prev = now;
    const step = (t: number) => {
      const ms = Math.min(48, t - prev);
      prev = t;
      if (kind === 'scroll' && el) {
        el.scrollLeft -= vx * ms;
        el.scrollTop -= vy * ms;
      } else {
        const zoom = gfx.viewport.zoom || 1;
        gfx.viewport.applyDeltaCenter((-vx * ms) / zoom, (-vy * ms) / zoom);
      }
      const k = Math.pow(FLING_DECAY, ms / 16);
      vx *= k;
      vy *= k;
      glide = Math.hypot(vx, vy) > 0.02 ? win.requestAnimationFrame(step) : 0;
    };
    glide = win.requestAnimationFrame(step);
  }

  const onDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    stopGlide();
    if (touches.size === 0 && !onCanvas(e)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (touches.size === 1) {
      const t = e.target as Element;
      const tool = gfx.tool.currentToolName$.peek();
      // Text that can be written in scrolls under a drag even when its note is
      // the selection: an open document's note is ALWAYS selected, so without
      // this a document could not be scrolled at all. Hold selects the text.
      const onText = !!t.closest?.('[contenteditable="true"]');
      const nativeHere =
        (tool !== 'default' && tool !== 'pan') ||
        !!t.closest?.(NATIVE_TARGET) ||
        (!onText && fingerOnSelection(e));
      start = last = { x: e.clientX, y: e.clientY };
      samples = [{ ...start, t: performance.now() }];
      scroller = nativeHere ? null : scrollerOf(t, t.closest?.('editor-host') ?? null);
      mode = nativeHere ? 'native' : 'pending';
      if (mode === 'pending') {
        // Held still: hand the finger to BlockSuite, which then moves the card,
        // box-selects, or selects text from the point it went down.
        holdTimer = win.setTimeout(() => {
          holdTimer = 0;
          if (mode !== 'pending' || touches.size !== 1 || !start) return;
          mode = 'native';
          holdRing(start);
          try { navigator.vibrate?.(12); } catch { /* not on iOS */ }
        }, HOLD_MS);
      }
      return; // the down always reaches BlockSuite
    }

    clearHold();
    if (touches.size === 2) {
      startTwo();
      // BlockSuite's pinch/pan pair needs this down to arm; without it, it
      // never fires, which is what we want.
      e.stopPropagation();
      return;
    }
    // A third finger: ignored, and kept from BlockSuite.
    e.stopPropagation();
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
    const p = { x: e.clientX, y: e.clientY };
    touches.set(e.pointerId, p);
    if (mode === 'native' || mode === 'idle') return;

    // Every other mode is ours. BlockSuite must not also act on this move, or
    // it marquees (one finger) or runs its own jumping pinch (two).
    e.preventDefault();
    e.stopPropagation();

    if (mode === 'pending') {
      if (!start || dist(p, start) < SLOP_PX) return;
      clearHold();
      mode = scroller ? 'scroll' : 'pan';
    }

    if (mode === 'pan' || mode === 'scroll') {
      if (last) moveBy(p.x - last.x, p.y - last.y);
      last = p;
      const t = performance.now();
      samples.push({ ...p, t });
      if (samples.length > 8) samples.shift();
      return;
    }

    if (mode === 'two' && touches.size >= 2 && lastMid) {
      const zoom = gfx.viewport.zoom || 1;
      const [a, b] = [...touches.values()];
      const m = mid(a, b);
      const d = Math.max(1, dist(a, b));
      // Pan by how far the pair's middle moved, then zoom about that middle by
      // how much the pair spread. Both from the SAME pair of fresh positions,
      // which is the whole fix.
      gfx.viewport.applyDeltaCenter(-(m.x - lastMid.x) / zoom, -(m.y - lastMid.y) / zoom);
      const anchor = gfx.viewport.toModelCoordFromClientCoord([m.x, m.y]);
      gfx.viewport.setZoom(zoom * (d / lastDist), { x: anchor[0], y: anchor[1] });
      lastMid = m;
      lastDist = d;
    }
  };

  const onUp = (e: PointerEvent) => {
    if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
    touches.delete(e.pointerId);
    clearHold();
    if (mode === 'two') mode = 'settle';
    if (touches.size === 0) {
      if (e.type === 'pointerup' && (mode === 'pan' || mode === 'scroll')) fling(mode, scroller);
      mode = 'idle';
      start = last = lastMid = null;
      scroller = null;
      samples = [];
    }
    // The up reaches BlockSuite, so its own drag and click state resets.
  };

  // iOS Safari zooms the whole PAGE on a pinch through its own gesture events,
  // whatever touch-action says. On the canvas the pinch is ours.
  const onGesture = (e: Event) => {
    if ((e.target as Element | null)?.closest?.('editor-host, .affine-edgeless-viewport')) e.preventDefault();
  };

  /**
   * THE PAGE MUST NOT TAKE THE DRAG. `preventDefault` on a pointer move does not
   * stop scrolling on iOS; only `touch-action` or a cancelled `touchmove` does.
   * The board is an iframe inside a page, so a downward drag the canvas did not
   * swallow went on to that page: it bounced, pulled to refresh, or in an in-app
   * browser started closing the sheet, and the pan stalled under the finger.
   * Every finger on the canvas is ours (we pan, scroll panels and pinch here),
   * so its touchmove is cancelled. Pointer events still arrive.
   */
  const onTouchMove = (e: TouchEvent) => {
    const t = e.target as Element | null;
    if (!t?.closest?.('editor-host, .affine-edgeless-viewport')) return;
    if (t.closest('input, textarea, select, video, audio')) return;
    if (e.cancelable) e.preventDefault();
  };

  container.addEventListener('pointerdown', onDown, true);
  doc.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  win.addEventListener('pointermove', onMove, { capture: true, passive: false });
  win.addEventListener('pointerup', onUp, true);
  win.addEventListener('pointercancel', onUp, true);
  for (const g of ['gesturestart', 'gesturechange'] as const) {
    doc.addEventListener(g, onGesture, { passive: false });
  }
  // A wheel or a trackpad takes over from a glide immediately.
  win.addEventListener('wheel', stopGlide, { capture: true, passive: true });

  return () => {
    stopGlide();
    clearHold();
    container.removeEventListener('pointerdown', onDown, true);
    doc.removeEventListener('touchmove', onTouchMove, true);
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('pointerup', onUp, true);
    win.removeEventListener('pointercancel', onUp, true);
    for (const g of ['gesturestart', 'gesturechange'] as const) doc.removeEventListener(g, onGesture);
    win.removeEventListener('wheel', stopGlide, true);
  };
}
