/**
 * THE SPINE — the film's structure, drawn over the board.
 *
 * ── WHAT IT IS FOR ───────────────────────────────────────────────────────────
 * The board holds a hierarchy: acts, sequences and scenes are in the screenplay,
 * a shot names the scene it covers. This is the layer that says: these five
 * shots are scene 3, these three scenes are the chase, the chase is in act two.
 *
 * ── WHY IT IS DRAWN AND NOT BUILT OUT OF BLOCKS ──────────────────────────────
 * A rail is a statement ABOUT things on the board and changes the instant a
 * shot is re-filed or a slugline renamed. As blocks they could be selected,
 * dragged out of step and undone into existence; as a drawing there is nothing
 * to get out of step — it is recomputed from the plan.
 *
 * ── WHAT CHANGED (December 2026), AND WHY ────────────────────────────────────
 * The founder: "the sequence setup braces and text are not nice, ensure this
 * will look good at different zoom levels". Measured, it was four things:
 *   • TEXT IN BOARD UNITS, unclamped — a 46-unit act title was 7px on screen
 *     at 15% zoom and 55px at 120%. Labels are now sized in SCREEN pixels,
 *     11–18px at any zoom (`labelPx`), and re-laid when the zoom moves.
 *   • BRACES 30–44 units deep over 1,000–3,000-unit spans read as bent lines,
 *     with a ±18% wobble. Now: straight rails with round caps, positioned in
 *     screen pixels so act and sequence rails never merge when zoomed out.
 *   • ONE LEVEL OF DETAIL — every heading drawn at every zoom, so far out the
 *     board was a smear of text. Now a map's rule (`lodFor`): far = act and
 *     sequence names only, as pills; middle = plus scene numbers on the rail;
 *     near = the full heading wrapped to two lines and "3 shots · 24 s".
 *   • MARKS THROUGH TEXT — the scene tick ran through its own heading and the
 *     cut arrows jittered between cards. The tick and the arrows are gone (left
 *     to right already says the order); every label sits right of the rails in
 *     the gutter or above its band, and a pill carries its own background.
 *
 * One SVG over the canvas, in model space, moved by the same transform the
 * canvas uses. `pointer-events: none` on the host, so it never takes a click.
 * It sits above the editor because the editor paints an opaque background.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import type { BlockStdScope } from '@blocksuite/std';

import type { MountedBoard } from '../blocksuite/editor';
import { THINKING_EDGE } from '../board/space';
import { GUTTER, type BoardPlan } from '../shot/layout';
import { boardPlan } from '../shot/shots';

const NS = 'http://www.w3.org/2000/svg';

// ── Level of detail ─────────────────────────────────────────────────────────

export type SpineDetail = 'far' | 'mid' | 'near';

/** Below 30%: names only. 30–60%: plus scene numbers. Above 60%: everything. */
export function lodFor(zoom: number): SpineDetail {
  if (zoom < 0.3) return 'far';
  if (zoom <= 0.6) return 'mid';
  return 'near';
}

export const LABEL_MIN_PX = 11;
export const LABEL_MAX_PX = 18;

/**
 * A label's size ON SCREEN: its design size scaled by the zoom, clamped to
 * 11–18px. Below 11 nobody reads it; above 18 a heading starts shouting over
 * the cards it labels.
 */
export function labelPx(designPx: number, zoom: number): number {
  return Math.min(LABEL_MAX_PX, Math.max(LABEL_MIN_PX, designPx * zoom));
}

/** A rail's weight on screen: 1.5–3px, a little heavier as you come in, so the
 *  line keeps the weight of the type beside it. */
export function strokePx(zoom: number): number {
  return Math.min(3, Math.max(1.5, 1.5 + 1.25 * zoom));
}

/** Design sizes (screen px at 100%), each clamped by `labelPx`. */
const SIZE = { pill: 15, sceneN: 20, heading: 15, meta: 13, num: 18 };

// ── Measuring ───────────────────────────────────────────────────────────────

/** Roughly how wide this face draws, for environments with no text metrics. */
function estimateWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.55;
}

function measuredWidth(node: SVGElement, fontSize: number): number {
  const fn = (node as unknown as { getComputedTextLength?: () => number }).getComputedTextLength;
  if (typeof fn === 'function') {
    try {
      const w = fn.call(node);
      // happy-dom answers 0 for everything; a real zero only happens for empty text.
      if (w > 0) return w;
    } catch { /* fall through to the estimate */ }
  }
  return estimateWidth(node.textContent ?? '', fontSize);
}

/**
 * The longest prefix of `text` that fits `maxWidth`, with an ellipsis when it had
 * to cut. Pure, and exported, so the trimming is testable without a font.
 * Binary search: `measure` is a layout read.
 */
export function trimToWidth(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string {
  if (maxWidth <= 0) return '';
  if (measure(text) <= maxWidth) return text;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(`${text.slice(0, mid).trimEnd()}…`) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  // Nothing fits: draw nothing rather than a lone "…", which reads as a fault.
  return lo > 0 ? `${text.slice(0, lo).trimEnd()}…` : '';
}

/**
 * A heading in AT MOST TWO LINES: wrap at word breaks, and only the second line
 * may be cut short (with an ellipsis). Pure. A slugline cut at one line lost the
 * time of day — the part that tells you which scene it is — so the first line
 * is never trimmed when a word break can save it.
 */
export function wrapTwoLines(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || maxWidth <= 0) return [];
  if (measure(clean) <= maxWidth) return [clean];
  const words = clean.split(' ');
  let first = '';
  let used = 0;
  for (let i = 0; i < words.length; i++) {
    const next = first ? `${first} ${words[i]}` : words[i]!;
    if (measure(next) > maxWidth) break;
    first = next;
    used = i + 1;
  }
  // One word longer than the line: that word is the line, cut.
  if (!used) return [trimToWidth(clean, maxWidth, measure)].filter(Boolean);
  const rest = words.slice(used).join(' ');
  const second = trimToWidth(rest, maxWidth, measure);
  return second ? [first, second] : [first];
}

function el(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/** A text node at a model-space size, measured against itself. */
function text(svg: SVGElement, s: string, x: number, y: number, size: number, cls: string): SVGElement {
  const t = el('text', { x, y, 'font-size': size, class: cls });
  t.textContent = s;
  svg.append(t);
  return t;
}

/** Seconds a scene's shots plan to run, from their props (cheap: no views). */
function plannedSeconds(std: BlockStdScope, ids: readonly string[]): number {
  let total = 0;
  for (const id of ids) {
    const d = (std.store.getBlock(id)?.model.props as { durationSec?: number } | undefined)?.durationSec;
    if (typeof d === 'number' && d > 0) total += d;
  }
  return Math.round(total);
}

/**
 * Draw the whole spine for this plan at this zoom. Exported for the tests,
 * which drive it at the zooms a person actually uses.
 */
export function paintSpine(
  svg: SVGElement,
  plan: BoardPlan,
  zoom: number,
  std: BlockStdScope,
): void {
  svg.replaceChildren();
  const z = Math.max(0.02, zoom);
  /** Model units per screen pixel. */
  const u = 1 / z;
  const lod = lodFor(z);
  const stroke = strokePx(z) * u;

  // Rails in SCREEN pixels from the gutter's left edge, so they never merge
  // zoomed out — but never beyond the gutter, whatever the zoom.
  const actX = Math.min(10 * u, GUTTER * 0.2);
  const seqX = Math.min(24 * u, GUTTER * 0.4);
  const labelX = seqX + 12 * u;

  // ── Rails ────────────────────────────────────────────────────────────────
  for (const act of plan.acts) {
    svg.append(el('line', {
      x1: actX, y1: act.y, x2: actX, y2: act.y + act.height,
      'stroke-width': stroke, class: 'vs-spine__rail vs-spine__rail--act',
    }));
  }
  for (const seq of plan.sequences) {
    svg.append(el('line', {
      x1: seqX, y1: seq.y + 4 * u, x2: seqX, y2: seq.y + seq.height - 4 * u,
      'stroke-width': stroke, class: 'vs-spine__rail vs-spine__rail--seq',
    }));
  }

  // ── Act and sequence names: pills ABOVE their band, never on a card ──────
  const pillPx = labelPx(SIZE.pill, z);
  const pillH = (pillPx + 6) * u;
  const padX = 8 * u;
  const pillAt = new Map<number, number>(); // band top → next free x on that line
  const pill = (title: string, top: number, kind: 'act' | 'seq') => {
    if (!title.trim()) return;
    const label = kind === 'act' ? title.toUpperCase() : title;
    const x0 = pillAt.get(top) ?? 0;
    const y = top - 4 * u - pillH;
    const rect = el('rect', {
      x: x0, y, height: pillH, rx: pillH / 2, class: `vs-spine__pill vs-spine__pill--${kind}`,
      'stroke-width': u,
    });
    svg.append(rect);
    const size = pillPx * u;
    const t = text(svg, '', x0 + padX, y + pillH / 2 + size * 0.36, size, `vs-spine__pill-text vs-spine__pill-text--${kind}`);
    t.textContent = trimToWidth(label, 280 * u, s => { t.textContent = s; return measuredWidth(t, size); });
    const w = measuredWidth(t, size) + padX * 2;
    rect.setAttribute('width', String(w));
    pillAt.set(top, x0 + w + 6 * u);
  };
  for (const act of plan.acts) pill(act.title, act.y, 'act');
  for (const seq of plan.sequences) pill(seq.title, seq.y, 'seq');

  // ── Scenes ───────────────────────────────────────────────────────────────
  if (lod !== 'far') {
    const room = GUTTER - labelX - 12 * u;
    for (const row of plan.rows) {
      const loose = !row.sceneKey;
      if (lod === 'mid') {
        const size = labelPx(SIZE.num, z) * u;
        const cy = row.y + 4 * u + size * 0.62;
        svg.append(el('circle', { cx: seqX, cy, r: 4 * u, class: 'vs-spine__dot' }));
        const t = text(svg, '', labelX, cy + size * 0.36, size, 'vs-spine__num');
        const s = loose ? 'Not on the script' : String(row.sceneNumber);
        t.textContent = trimToWidth(s, room, v => { t.textContent = v; return measuredWidth(t, size); });
        continue;
      }
      // near
      const nSize = labelPx(SIZE.sceneN, z) * u;
      const hSize = labelPx(SIZE.heading, z) * u;
      const mSize = labelPx(SIZE.meta, z) * u;
      let y = row.y + 4 * u + nSize;
      svg.append(el('circle', { cx: seqX, cy: y - nSize * 0.36, r: 4 * u, class: 'vs-spine__dot' }));
      text(svg, loose ? 'Not on the script' : `Scene ${row.sceneNumber}`, labelX, y, nSize, 'vs-spine__scene-n');
      if (!loose && row.heading) {
        const probe = text(svg, '', labelX, 0, hSize, 'vs-spine__scene-h');
        const lines = wrapTwoLines(row.heading, room, s => { probe.textContent = s; return measuredWidth(probe, hSize); });
        probe.remove();
        for (const line of lines) {
          y += hSize * 1.35;
          text(svg, line, labelX, y, hSize, 'vs-spine__scene-h');
        }
      }
      const n = row.shotIds.length;
      const secs = n ? plannedSeconds(std, row.shotIds) : 0;
      const meta = n
        ? `${n} shot${n === 1 ? '' : 's'}${secs ? ` · ${secs} s` : ''}`
        : 'No shots yet';
      y += mSize * 1.5;
      const m = text(svg, '', labelX, y, mSize, 'vs-spine__meta');
      m.textContent = trimToWidth(meta, room, v => { m.textContent = v; return measuredWidth(m, mSize); });
    }
  }

  // ── Unsorted: the name of the top-left column, right-aligned over it ────
  const uSize = labelPx(SIZE.pill, z) * u;
  text(svg, 'Unsorted', THINKING_EDGE, -10 * u, uSize, 'vs-spine__unsorted')
    .setAttribute('text-anchor', 'end');
}

export function installSpine(board: MountedBoard, container: HTMLElement): () => void {
  const gfx = board.std.get(GfxControllerIdentifier);

  const host = document.createElement('div');
  host.className = 'vs-spine';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'vs-spine__svg');
  host.append(svg);
  /** FIRST CHILD: the lowest of the chrome, below the panel and toolbars. */
  container.prepend(host);

  let paintedZoom = 0;
  function paint(): void {
    const plan = boardPlan(board.std);
    // A board with no structure gets no chrome at all — see `hasStructure`.
    if (plan.flat) { svg.replaceChildren(); host.hidden = true; return; }
    host.hidden = false;
    paintedZoom = gfx.viewport.zoom || 1;
    paintSpine(svg, plan, paintedZoom, board.std);
  }

  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (host.isConnected) paint();
    });
  };

  /**
   * FOLLOW THE CANVAS EXACTLY: the transform BlockSuite gives its own blocks,
   * written directly on every frame of a pan. Labels are laid out for a zoom,
   * so a zoom that moved them more than ~10% — or across a detail level —
   * re-lays them, at most once a frame. Panning measures nothing.
   */
  function place(): void {
    const { translateX, translateY, zoom } = gfx.viewport;
    svg.style.transformOrigin = '0 0';
    svg.style.transform = `translate(${translateX}px, ${translateY}px) scale(${zoom})`;
    if (!paintedZoom || host.hidden) return;
    if (lodFor(zoom) !== lodFor(paintedZoom) || Math.abs(Math.log(zoom / paintedZoom)) > 0.1) schedule();
  }

  place();
  paint();

  const onViewport = gfx.viewport.viewportUpdated.subscribe(place);
  /** ONE REPAINT PER FRAME, not one per write: `blockUpdated` fires on every
   *  pointermove of a drag and once per card when the board re-flows. */
  const onDoc = board.store.slots.blockUpdated.subscribe(schedule);

  return () => {
    onViewport.unsubscribe();
    onDoc.unsubscribe();
    host.remove();
  };
}
