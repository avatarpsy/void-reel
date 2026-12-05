/**
 * EVERY ITEM HAS ONE HOME, AND IT MOVES WITH ITS SCENE.
 *
 * ── THE REPORT ───────────────────────────────────────────────────────────────
 * "The images, audio and other stuff must be organized cleanly, it's currently
 * struggling to organize." Measured, the cause was one region doing two jobs:
 * the x < 0 "thinking" area held both work about NO scene and each scene's
 * references at that scene's y — in a flow up to 2,088 wide, right-aligned 940
 * units left of the origin, so a scene's pictures sat 1,300–2,700 units from its
 * shots. Nothing moved them when the row moved (`relayoutShots` moved shots
 * only), so adding one scene above left every reference beside the wrong row.
 *
 * ── THREE HOMES, ONE RULE EACH ───────────────────────────────────────────────
 *   1. A picture a SHOT uses lives in the shot card (it always did).
 *   2. A picture about a SCENE lives on that scene's SHELF: three uniform tile
 *      columns immediately left of the spine (`SHELF_X`…`SHELF_RIGHT` in
 *      `shot/layout.ts`), top-aligned with its row, wrapping into more rows.
 *      A shelf taller than its row makes the row taller (`planBoard`'s
 *      `shelfHeights`) instead of spilling into the next scene.
 *   3. Anything with no scene goes to UNSORTED, the top-left column left of the
 *      screenplay (`UNSORTED_RIGHT` in `space.ts`).
 *
 * ── SHELF MEMBERSHIP, PRECISELY ──────────────────────────────────────────────
 * A block is on scene S's shelf when BOTH hold:
 *   • its `boardMeta.sceneKey` is S (the block says what it is about), and
 *   • its centre lies inside the shelf COLUMN (x between `SHELF_X` and
 *     `SHELF_RIGHT`).
 * Both, because each alone is wrong: a tagged reference the user dragged out
 * beside a shot is a decision and must stay where they put it (the board-layout
 * contract: never move the user's work behind their back), and an untagged
 * picture that happens to sit in the column belongs to no scene. Membership is
 * re-read from the document every time, so there is no third list to drift.
 *
 * Imports go one way: this reads `space.ts`, `metrics.ts`, `board-meta.ts` and
 * the pure `shot/layout.ts`. It must NOT import `shot/shots.ts` — `shots.ts`
 * imports this to move shelves with their rows.
 */
import { GfxControllerIdentifier, type GfxModel } from '@blocksuite/std/gfx';
import type { BlockStdScope } from '@blocksuite/std';

import { readBlockMeta } from './board-meta';
import { REF_W, TILE_GAP, type Size, audioBox, cardBox } from './metrics';
import {
  type Box, OWNED_FLAVOURS, UNSORTED_RIGHT, batchClearance, bboxOf, boundsOf, drawnBounds,
  isLayoutInert, overlaps, shiftModel,
} from './space';
import { SHELF_RIGHT, SHELF_W, SHELF_X } from '../shot/layout';
import { SCREENPLAY_GUTTER, SCREENPLAY_W } from '../shot/screenplay-doc';

/** The slot pitch on a shelf: one tile and the gap after it. */
const PITCH = REF_W + TILE_GAP;

/**
 * Lay tiles on a shelf. PURE, so the tests drive it directly.
 *
 * Column SLOTS, not a free flow: every slot is one tile wide, so the columns
 * stay straight whatever the pictures are — a 9:16 tile (180 wide) sits centred
 * in its 240 slot instead of pulling the next tile left. Each row is as tall as
 * its tallest tile. An item wider than a slot (an old 360-wide reference, a
 * note) takes as many slots as it needs; one wider than the whole shelf takes a
 * row of its own, left-aligned.
 *
 * Boxes come back in the order the sizes went in — the caller's order IS the
 * reading order.
 */
export function shelfLayout(
  sizes: readonly Size[],
  at: { x: number; y: number },
  width = SHELF_W,
): Box[] {
  const cols = Math.max(1, Math.floor((width + TILE_GAP) / PITCH));
  const out: Box[] = [];
  let col = 0;
  let rowY = at.y;
  let rowH = 0;
  for (const size of sizes) {
    const span = Math.min(cols, Math.max(1, Math.ceil((size.w + TILE_GAP) / PITCH)));
    if (col > 0 && col + span > cols) {
      col = 0;
      rowY += rowH + TILE_GAP;
      rowH = 0;
    }
    const slotW = span * PITCH - TILE_GAP;
    const x = size.w >= slotW
      ? at.x + col * PITCH
      : at.x + col * PITCH + Math.round((slotW - size.w) / 2);
    out.push({ x, y: rowY, w: size.w, h: size.h });
    rowH = Math.max(rowH, size.h);
    col += span;
    if (col >= cols) {
      col = 0;
      rowY += rowH + TILE_GAP;
      rowH = 0;
    }
  }
  return out;
}

/** Top to bottom, then left to right — exactly, with no banding. After a
 *  layout every tile in a row shares its `y`, so this reproduces the order the
 *  layout used, which is what makes a second tidy a no-op. */
export function byReadingOrder<T extends { box: Box }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
}

/** Is this box's centre in the shelf column? */
export function inShelfColumn(box: Box): boolean {
  const cx = box.x + box.w / 2;
  return cx >= SHELF_X && cx <= SHELF_RIGHT;
}

export type TileKind = 'image' | 'video' | 'audio' | 'other';

export interface ShelfMember {
  id: string;
  model: GfxModel;
  box: Box;
  kind: TileKind;
}

/** What a canvas block is, for tile sizing and ordering. */
export function tileKindOf(std: BlockStdScope, model: GfxModel): TileKind {
  const id = (model as unknown as { id?: string }).id ?? '';
  const meta = readBlockMeta(std.store.doc.spaceDoc, id);
  if (meta?.kind) return meta.kind;
  return (model as unknown as { flavour?: string }).flavour === 'affine:image' ? 'image' : 'other';
}

/** Every shelf on the board, by scene key. See the membership rule above. */
export function shelfMembers(std: BlockStdScope): Map<string, ShelfMember[]> {
  const gfx = std.get(GfxControllerIdentifier);
  const doc = std.store.doc.spaceDoc;
  const out = new Map<string, ShelfMember[]>();
  for (const model of gfx.gfxElements as GfxModel[]) {
    const m = model as unknown as { id?: string; flavour?: string };
    if (!m.id || (m.flavour && OWNED_FLAVOURS.has(m.flavour))) continue;
    if (isLayoutInert(model)) continue;
    const sceneKey = readBlockMeta(doc, m.id)?.sceneKey;
    if (!sceneKey) continue;
    const box = drawnBounds(model);
    if (!box || !box.w || !box.h || !inShelfColumn(box)) continue;
    const list = out.get(sceneKey) ?? [];
    list.push({ id: m.id, model, box, kind: tileKindOf(std, model) });
    out.set(sceneKey, list);
  }
  return out;
}

/** How tall each shelf is — what `planBoard` reserves in its row. */
export function shelfHeights(members: ReadonlyMap<string, readonly ShelfMember[]>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, list] of members) {
    const bb = bboxOf(list.map(m => m.box));
    if (bb) out.set(key, bb.h);
  }
  return out;
}

/**
 * THE TILE a media block should be, from the aspect of the box it already has.
 * Within a pixel of the current box counts as already right, so rounding can
 * never make a second tidy move anything.
 */
export function tileFor(kind: TileKind, box: Box): Size {
  if (kind === 'other') return { w: box.w, h: box.h };
  const want = kind === 'audio' ? audioBox() : cardBox(kind, { w: box.w, h: box.h });
  return Math.abs(want.w - box.w) <= 1 && Math.abs(want.h - box.h) <= 1
    ? { w: box.w, h: box.h }
    : want;
}

/** True boxes of everything on the canvas except `exclude` — what a shelf must
 *  not land on. NOT `occupancy`: that grows the storyboard by the spine's margin,
 *  and the shelf is deliberately inside that margin, beside its row. */
function trueObstacles(std: BlockStdScope, exclude: Iterable<string>): Box[] {
  const gfx = std.get(GfxControllerIdentifier);
  const skip = new Set(exclude);
  const out: Box[] = [];
  for (const model of gfx.gfxElements as GfxModel[]) {
    const id = (model as unknown as { id?: string }).id;
    if (id && skip.has(id)) continue;
    if (isLayoutInert(model)) continue;
    const box = drawnBounds(model);
    if (box && box.w && box.h) out.push(box);
  }
  return out;
}

/**
 * WHERE NEW TILES GO ON A SCENE'S SHELF.
 *
 * When the shelf is as the board left it (every member in its slot), the new
 * tiles CONTINUE it — the next free slot, wrapping into a new row — so ten
 * references for one scene read as one block, not ten stacked singles. When the
 * user has rearranged it, their arrangement is left alone and the new tiles
 * start a row under it. Either way the batch then moves DOWN, as one, until no
 * tile stands on anything (spinners included, via `extra`).
 */
export function placeOnShelf(
  std: BlockStdScope,
  row: { sceneKey: string; y: number },
  sizes: readonly Size[],
  opts: { exclude?: Iterable<string>; extra?: readonly Box[] } = {},
): Box[] {
  if (!sizes.length) return [];
  const skip = new Set(opts.exclude ?? []);
  const members = byReadingOrder(
    (shelfMembers(std).get(row.sceneKey) ?? []).filter(m => !skip.has(m.id)),
  );
  const origin = { x: SHELF_X, y: row.y };

  let laid: Box[];
  if (!members.length) {
    laid = shelfLayout(sizes, origin);
  } else {
    const canon = shelfLayout(members.map(m => m.box), origin);
    const untouched = members.every((m, i) => canon[i].x === m.box.x && canon[i].y === m.box.y);
    if (untouched) {
      laid = shelfLayout([...members.map(m => m.box), ...sizes], origin).slice(members.length);
    } else {
      const bottom = Math.max(...members.map(m => m.box.y + m.box.h));
      laid = shelfLayout(sizes, { x: SHELF_X, y: bottom + TILE_GAP });
    }
  }

  const obstacles = [...trueObstacles(std, skip), ...(opts.extra ?? [])];
  const dy = batchClearance(laid, obstacles);
  return dy ? laid.map(b => ({ ...b, y: b.y + dy })) : laid;
}

/**
 * Write a box to a block, size included — and, for an `affine:image`, its own
 * `width`/`height` props too, which `addImages` keeps in step with the box (see
 * `resize` in `asset-media.ts`).
 */
export function writeBlockBox(std: BlockStdScope, id: string, box: Box): boolean {
  const r = (n: number) => Math.round(n);
  const xywh = `[${r(box.x)},${r(box.y)},${r(box.w)},${r(box.h)}]`;
  const block = std.store.getBlock(id);
  if (block) {
    const props = block.model.props as { xywh?: string; width?: number; height?: number };
    if (props.xywh === xywh) return false;
    std.store.updateBlock(block.model, {
      xywh,
      ...(typeof props.width === 'number' ? { width: r(box.w) } : {}),
      ...(typeof props.height === 'number' ? { height: r(box.h) } : {}),
    });
    return true;
  }
  const gfx = std.get(GfxControllerIdentifier);
  const el = gfx.surface?.getElementById(id);
  if (!el) return false;
  const cur = boundsOf(el);
  if (cur && cur.x === r(box.x) && cur.y === r(box.y) && cur.w === r(box.w) && cur.h === r(box.h)) return false;
  gfx.updateElement(el as never, { xywh });
  return true;
}

/**
 * ── OLD BOARDS: THE SCREENPLAY MOVES TO ITS NEW PLACE, ONCE ────────────────
 *
 * Every board made before the shelves has its screenplay at the old spot
 * (x −780), which is now the shelf column — so on an old board the first scene
 * shelves would have to clear the script and drop below it, which is the
 * misalignment this whole change exists to remove.
 *
 * So on open, ONLY when the screenplay is still exactly where the board put it
 * (x −780, y 0 — a script the user moved is their decision and is left alone):
 *   • everything wholly left of the OLD thinking edge (−940) — the old thinking
 *     region — shifts LEFT, as one cluster, by the distance the edge moved, so
 *     its arrangement is intact and it lands in Unsorted;
 *   • then the screenplay moves to its new place, if that spot is now clear.
 * If the new spot would still land on something, NOTHING moves.
 *
 * Shots never move here; nothing is resized; nothing is re-tidied. Scene
 * references from the old thinking region stay together in Unsorted until a
 * tidy (`board_arrange`) files them onto their shelves — a tidy re-files items
 * the user may have arranged, so it stays a thing someone asks for.
 *
 * Not an undo step (`withoutTransact`): there is nothing here the user did.
 */
export const OLD_SCREENPLAY_X = -780;
const OLD_THINKING_EDGE = -940;

export function migrateOldHomes(std: BlockStdScope): boolean {
  if (std.store.readonly) return false;
  const script = std.store.getBlocksByFlavour('voidspace:screenplay')[0];
  if (!script) return false;
  const sBox = boundsOf(script.model);
  if (!sBox || sBox.x !== OLD_SCREENPLAY_X || sBox.y !== 0) return false;

  // Where `ensureScript` puts a new panel, so an old board ends up identical
  // to a new one.
  const target: Box = { x: -(SCREENPLAY_W + SCREENPLAY_GUTTER), y: 0, w: sBox.w, h: sBox.h };
  const dx = UNSORTED_RIGHT - OLD_THINKING_EDGE;

  const gfx = std.get(GfxControllerIdentifier);
  const cluster: GfxModel[] = [];
  const staying: Box[] = [];
  const scriptId = script.id;
  for (const model of gfx.gfxElements as GfxModel[]) {
    const m = model as unknown as { id?: string; flavour?: string; group?: unknown };
    if (m.id === scriptId) continue;
    const box = drawnBounds(model);
    if (!box || !box.w || !box.h) continue;
    if (isLayoutInert(model) && m.flavour !== 'affine:frame') continue;
    if (m.group) continue; // moved by its group/frame
    if (box.x + box.w <= OLD_THINKING_EDGE) cluster.push(model);
    else staying.push(box);
  }
  const clear = !staying.some(b => overlaps(b, target))
    && !cluster.some(mo => {
      const b = drawnBounds(mo)!;
      return overlaps({ ...b, x: b.x + dx }, target);
    });
  if (!clear) return false;

  std.store.withoutTransact(() => {
    for (const model of cluster) shiftModel(gfx as never, model, dx, 0);
    std.store.updateBlock(script.model, {
      xywh: `[${target.x},${target.y},${sBox.w},${sBox.h}]`,
    });
  });
  return true;
}
