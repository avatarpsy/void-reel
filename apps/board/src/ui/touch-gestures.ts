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
 * So touch is handled here and BlockSuite never sees a touch MOVE that we use:
 *
 *   one finger, empty canvas or an unselected card → pan, 1:1 with the finger
 *   one finger on the current selection             → BlockSuite (move/resize)
 *   one finger with a drawing tool                  → BlockSuite (draw)
 *   two fingers anywhere                            → pan + pinch together
 *   a tap                                           → BlockSuite (select)
 *
 * "Tap to select, then drag to move" is the phone rule because a storyboard is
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

/** Things a finger must be able to use directly, never pan through. */
const NATIVE_TARGET =
  'input, textarea, select, button, a[href], video, audio, [contenteditable="true"], ' +
  'edgeless-selected-rect, affine-edgeless-selected-rect, .vs-media-inspector';

type Pt = { x: number; y: number };

const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);

export function installTouchGestures(board: MountedBoard, container: HTMLElement): () => void {
  const gfx = board.std.get(GfxControllerIdentifier);
  const touches = new Map<number, Pt>();

  /**
   * idle    nothing down
   * native  BlockSuite owns this finger (drawing, moving the selection)
   * pending one finger down, not yet far enough to be a pan
   * pan     one finger panning
   * two     two fingers: pan + pinch
   * settle  a finger lifted out of `two`; wait for the rest, so the view does
   *         not lurch when the remaining finger becomes a one-finger pan
   */
  let mode: 'idle' | 'native' | 'pending' | 'pan' | 'two' | 'settle' = 'idle';
  let start: Pt | null = null;
  let last: Pt | null = null;
  let lastMid: Pt | null = null;
  let lastDist = 0;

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

  const onDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    if (touches.size === 0 && !onCanvas(e)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (touches.size === 1) {
      const t = e.target as Element;
      const tool = gfx.tool.currentToolName$.peek();
      const nativeHere =
        (tool !== 'default' && tool !== 'pan') ||
        !!t.closest?.(NATIVE_TARGET) ||
        fingerOnSelection(e);
      mode = nativeHere ? 'native' : 'pending';
      start = last = { x: e.clientX, y: e.clientY };
      return; // the down always reaches BlockSuite
    }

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

    const zoom = gfx.viewport.zoom || 1;

    if (mode === 'pending') {
      if (!start || dist(p, start) < SLOP_PX) return;
      mode = 'pan';
    }

    if (mode === 'pan') {
      if (last) gfx.viewport.applyDeltaCenter(-(p.x - last.x) / zoom, -(p.y - last.y) / zoom);
      last = p;
      return;
    }

    if (mode === 'two' && touches.size >= 2 && lastMid) {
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
    if (mode === 'two') mode = 'settle';
    if (touches.size === 0) {
      mode = 'idle';
      start = last = lastMid = null;
    }
    // The up reaches BlockSuite, so its own drag and click state resets.
  };

  container.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointermove', onMove, { capture: true, passive: false });
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);

  return () => {
    container.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
  };
}
