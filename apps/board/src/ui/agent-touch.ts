/**
 * THE THING THE AGENT JUST CHANGED LIGHTS UP.
 *
 * Every agent edit comes through one place (`onMessage` in agent/rpc.ts), which
 * opens a watch before the verb runs and closes it after. The watch listens to
 * the document itself, so no verb says what it changed and a new one needs
 * nothing here. A change that arrives from the server (`write_board`, written
 * with no board open) is lit too, through `remote`.
 *
 * A glow is drawn ABOVE the canvas in the chrome, like ui/spine.ts: arrows and
 * canvas text have no element of their own, and the agent's screenshots, which
 * picture the blocks, never have it in them.
 *
 * The video editor does the same for clips (apps/web services/agent-touch.ts).
 */
import { GfxControllerIdentifier, type GfxModel } from '@blocksuite/std/gfx';
import type { BlockModel } from '@blocksuite/store';
import type { MountedBoard } from '../blocksuite/editor';

/** How long a changed item stays lit. Same as vs-touch in voidspace.css. */
export const TOUCH_MS = 2600;
/** Someone who used the board this recently is not moved away from where they are. */
const HANDS_OFF_MS = 4000;
/** A verb that makes something frames it itself; look at where that ended up. */
const SETTLE_MS = 500;
/** More than this from the server at once is a board catching up, not an edit. */
const REMOTE_MAX = 12;
/** Changed parts of one document that are measured; the first ones say where. */
const PARTS_MAX = 40;

/** Where a thing is, not what it says. */
const PLACE = new Set(['xywh', 'index', 'edgeless', 'lockedBySelf']);

/** A canvas item, and the parts inside it that changed (none = all of it). */
export type Touched = Map<string, Set<string>>;

export interface AgentTouch {
  /** Listen until the returned function is called with the message's own arguments. */
  watch(): (args?: Record<string, unknown>) => void;
  destroy(): void;
}

type Change = { id: string; placeOnly: boolean };
type Rect = { left: number; top: number; right: number; bottom: number };

export function installAgentTouch(
  board: MountedBoard,
  container: HTMLElement,
  opts: { remote?: boolean } = {},
): AgentTouch {
  const gfx = board.std.get(GfxControllerIdentifier);
  const watches = new Set<Change[]>();
  let fromServer: Change[] | null = null;

  const host = document.createElement('div');
  host.className = 'vs-touches';
  container.append(host);

  let lastHand = -Infinity;
  const hand = () => { lastHand = performance.now(); };
  const HANDS = ['pointerdown', 'wheel', 'keydown'] as const;
  for (const e of HANDS) window.addEventListener(e, hand, { capture: true, passive: true });

  // ── What changed ──────────────────────────────────────────────────────────

  function heard(change: Change, local: boolean): void {
    if (local) { for (const w of watches) w.push(change); return; }
    if (!opts.remote || change.placeOnly) return;
    if (!fromServer) {
      const batch: Change[] = fromServer = [];
      setTimeout(() => {
        fromServer = null;
        const touched = resolve(batch);
        if (touched.size <= REMOTE_MAX) light(touched);
      }, 80);
    }
    fromServer.push(change);
  }

  const blocks = board.store.slots.blockUpdated.subscribe(e => {
    heard({ id: e.id, placeOnly: e.type === 'update' && PLACE.has(e.props.key) }, e.isLocal);
  });
  const surface = gfx.surface;
  const added = surface?.elementAdded.subscribe(e => heard({ id: e.id, placeOnly: false }, e.local));
  const updated = surface?.elementUpdated.subscribe(e =>
    heard({ id: e.id, placeOnly: Object.keys(e.props).every(k => PLACE.has(k)) }, e.local));

  /** The item on the canvas this is, or is inside of. */
  function itemOf(id: string): string | null {
    if (gfx.surface?.hasElementById(id)) return id;
    let block = board.store.getBlock(id)?.model;
    while (block) {
      const up = block.parent;
      if (!up) return null; // the page itself
      if (up.flavour === 'affine:page' || up.flavour === 'affine:surface') {
        return block.flavour === 'affine:surface' ? null : block.id;
      }
      // Things in a frame are drawn on the canvas like any other.
      if (up.flavour === 'affine:frame') return block.id;
      block = up;
    }
    return null;
  }

  /** Which item each part is in now: a removed part no longer knows. */
  function homes(): Map<string, string> {
    const out = new Map<string, string>();
    for (const model of gfx.layer.blocks) {
      const walk = (m: { id: string; children: readonly BlockModel[] }) => {
        for (const c of m.children) { if (!out.has(c.id)) out.set(c.id, model.id); walk(c); }
      };
      if (model.flavour !== 'affine:frame') walk(model);
    }
    return out;
  }

  /**
   * New and changed items. One that only moved counts when the message named
   * it, or it is the only one: a new shot slides every later card along, and
   * lighting all of them would say nothing.
   */
  function resolve(changes: readonly Change[], args?: Record<string, unknown>, before?: Map<string, string>): Touched {
    const out: Touched = new Map();
    const whole = new Set<string>();
    const moved = new Set<string>();
    for (const c of changes) {
      const was = before?.get(c.id);
      const item = itemOf(c.id) ?? (was && board.store.getBlock(was) ? was : null);
      if (!item) continue;
      if (c.placeOnly) { moved.add(item); continue; }
      const parts = out.get(item) ?? out.set(item, new Set()).get(item)!;
      if (item === c.id) whole.add(item);
      else parts.add(c.id);
    }
    for (const id of whole) out.get(id)!.clear();
    const slid = [...moved].filter(id => !out.has(id));
    if (slid.length) {
      const said = args ? JSON.stringify(args) : '';
      const named = slid.filter(id => said.includes(id));
      const chosen = named.length ? named : !out.size && slid.length === 1 ? slid : [];
      for (const id of chosen) out.set(id, new Set());
    }
    return out;
  }

  // ── The light ─────────────────────────────────────────────────────────────

  type Lit = { el: HTMLElement; parts: Set<string>; until: number };
  const lit = new Map<string, Lit>();
  let frame = 0;

  /** On screen, relative to the layer. Parts of a document are where the page drew them. */
  function rectOf(id: string, parts: ReadonlySet<string>): Rect | null {
    const base = host.getBoundingClientRect();
    const drawnAt = (selector: string) => {
      const r = board.host.querySelector(selector)?.getBoundingClientRect();
      return r?.width && r.height ? r : null;
    };
    const drawn = [...parts].slice(0, PARTS_MAX)
      .map(part => drawnAt(`[data-block-id="${CSS.escape(part)}"]`))
      .filter(r => r !== null);
    // A whole note: its card as drawn. The stored box is short of it while text is still being laid out.
    const card = drawn.length ? null : drawnAt(`affine-edgeless-note[data-block-id="${CSS.escape(id)}"] edgeless-note-background`);
    if (card) drawn.push(card);
    if (drawn.length) {
      return {
        left: Math.min(...drawn.map(r => r.left)) - base.left, top: Math.min(...drawn.map(r => r.top)) - base.top,
        right: Math.max(...drawn.map(r => r.right)) - base.left, bottom: Math.max(...drawn.map(r => r.bottom)) - base.top,
      };
    }
    const b = (gfx.getElementById(id) as GfxModel | null)?.elementBound;
    if (!b) return null;
    const { translateX, translateY, zoom } = gfx.viewport;
    const left = b.x * zoom + translateX, top = b.y * zoom + translateY;
    return { left, top, right: left + b.w * zoom, bottom: top + b.h * zoom };
  }

  const PAD = 5;
  /** Every frame while something is lit: it follows a pan, a growing note and a re-flow alike. */
  function draw(): void {
    frame = 0;
    const now = performance.now();
    for (const [id, l] of lit) {
      const r = l.until > now ? rectOf(id, l.parts) : null;
      if (!r) { l.el.remove(); lit.delete(id); continue; }
      l.el.style.transform = `translate(${r.left - PAD}px, ${r.top - PAD}px)`;
      l.el.style.width = `${r.right - r.left + PAD * 2}px`;
      l.el.style.height = `${r.bottom - r.top + PAD * 2}px`;
    }
    if (lit.size) frame = requestAnimationFrame(draw);
  }

  function light(touched: Touched): void {
    for (const [id, parts] of touched) {
      const was = lit.get(id);
      was?.el.remove(); // a new element starts its light again
      const el = document.createElement('div');
      el.className = 'vs-touch';
      el.dataset.item = id;
      host.append(el);
      // Changed twice while lit: both places stay lit, and "all of it" wins.
      const both = was && was.parts.size && parts.size ? new Set([...was.parts, ...parts]) : new Set(was && !was.parts.size ? [] : parts);
      lit.set(id, { el, parts: both, until: performance.now() + TOUCH_MS });
    }
    cancelAnimationFrame(frame);
    draw(); // placed before it is ever painted
  }

  // ── Going there ───────────────────────────────────────────────────────────

  let going: ReturnType<typeof setTimeout> | undefined;
  /** Bring the edit into view, at the zoom the person has. The latest edit wins. */
  function goTo(touched: Touched): void {
    clearTimeout(going);
    if (!touched.size) return;
    going = setTimeout(() => {
      if (performance.now() - lastHand < HANDS_OFF_MS) return;
      // Something is open full size: its own page decides what is on screen.
      if (document.documentElement.dataset.focusMode) return;
      const vp = gfx.viewport;
      const rects = [...touched].map(([id, parts]) => rectOf(id, parts)).filter((r): r is Rect => !!r);
      const seen = (r: Rect) => r.right > 40 && r.left < vp.width - 40 && r.bottom > 80 && r.top < vp.height - 80;
      if (!rects.length || rects.some(seen)) return;
      const { left, top, right, bottom } = rects[0]!;
      // Its middle; or its top, when it is taller than the window.
      const x = (left + right) / 2;
      const y = Math.min((top + bottom) / 2, top + vp.height / 2 - 90);
      const calm = document.hidden || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      vp.setViewport(vp.zoom, [(x - vp.translateX) / vp.zoom, (y - vp.translateY) / vp.zoom], !calm);
    }, SETTLE_MS);
  }

  return {
    watch() {
      const changes: Change[] = [];
      const before = homes();
      watches.add(changes);
      return args => {
        watches.delete(changes);
        if (!changes.length) return;
        const touched = resolve(changes, args, before);
        light(touched);
        goTo(touched);
      };
    },
    destroy() {
      clearTimeout(going);
      cancelAnimationFrame(frame);
      blocks.unsubscribe(); added?.unsubscribe(); updated?.unsubscribe();
      for (const e of HANDS) window.removeEventListener(e, hand, { capture: true });
      host.remove();
    },
  };
}
