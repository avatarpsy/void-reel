/**
 * TIDYING UP — the verb the agent did not have.
 *
 * ── WHY THIS IS A TOOL AND NOT A PROMPT INSTRUCTION ──────────────────────────
 * The board's own prompt describes the brainstorm as two halves: "get it out fast
 * and messy, THEN give it shape… when it slows down, cluster what is there into
 * frames". The second half had no tool behind it. The only way to tidy was
 * `board_edit_canvas` with a `move` op per element, at coordinates the agent had
 * to compute — and `relaxOverlaps`'s own comments prove that is impossible from
 * where the agent stands:
 *
 *   a NOTE grows to fit its text (measured: 150×100 asked for, 150×284 made)
 *   a MIND MAP lays itself out; its bounds are whatever the tree needs
 *
 * So the sizes an arrangement depends on are not knowable when the call is
 * written. They ARE knowable here, after the fact, in the client, off the real
 * boxes. That asymmetry is the whole argument for this file: layout is a
 * measurement problem, and only one side of the bridge can measure.
 *
 * ── WHAT IT WILL NOT DO ──────────────────────────────────────────────────────
 * It never touches an `owned` block. The filmstrip's order IS the compile order
 * (`readShots` sorts by x), so a generic "tidy" that moved shot cards would
 * silently renumber the film — the single most expensive thing a tidy could do.
 * Those have their own verbs and this refuses them by name.
 */
import { GfxControllerIdentifier, type GfxModel } from '@blocksuite/std/gfx';
import { EdgelessCRUDIdentifier } from '@blocksuite/affine/blocks/surface';
import type { BlockStdScope } from '@blocksuite/std';
import { Text } from '@blocksuite/store';

import { adoptIntoFrame } from './canvas';
import { type NearSpec, type PlacedNear, planPlacement, resolveNear } from './near';
import { readBlockMeta } from './board-meta';
import { byReadingOrder, shelfLayout, tileFor, tileKindOf, writeBlockBox } from './homes';
import { CARD_GAP } from './metrics';
import { SHELF_X } from '../shot/layout';
import { boardPlan, readShots, relayoutShots } from '../shot/shots';
import {
  type Box, OWNED_FLAVOURS, ROW_MAX_W, UNSORTED_RIGHT, UNSORTED_TOP, batchClearance, bboxOf,
  boundsOf, drawnBounds, flow, isLayoutInert, layoutUnits, occupancy, reserveFlow, shiftModel,
  translateUnit,
} from './space';

export type ArrangeAs = 'row' | 'column' | 'grid' | 'tidy';

export interface ArrangeRequest {
  /** What to arrange. Empty means everything loose the agent is allowed to move. */
  ids?: string[];
  /**
   * Arrange the references that say they are ABOUT this scene, and line them up
   * beside that scene's own row.
   *
   * The answer to "what have we got for scene 3, and can you tidy it" without the
   * agent keeping its own list of which picture belongs where — the blocks say so
   * themselves (`BlockMeta.sceneKey`). Combines with `ids`: named ids win.
   */
  sceneKey?: string;
  as?: ArrangeAs;
  /** Wrap the result in a titled frame, which then OWNS what is inside it. */
  frame?: string;
  /** Keep the arrangement where it already is rather than moving it to the
   *  thinking region. The right answer when the user asked to tidy something
   *  they are looking at. */
  inPlace?: boolean;
  /**
   * MOVE THESE BESIDE SOMETHING — "put the song next to its lyrics".
   *
   * The same anchor the media tools take (`board/near.ts`): an element id, an
   * optional document section, an optional side. The named items become a
   * column beside it (top-aligned with the section when one is named), cleared
   * of everything else. Needs `ids` (or `sceneKey`) — moving "everything" next
   * to one note is never what was meant.
   */
  near?: NearSpec;
}

export interface ArrangeResult {
  moved: number;
  /** A home tidy that found everything already home — a success, not a no-op. */
  alreadyTidy?: boolean;
  frameId?: string;
  problems: string[];
  /** With `near`: where it went, in words the agent can repeat. */
  placedNear?: PlacedNear;
}

/** An element this may move: on the canvas, not owned, not positioned by a parent. */
interface Movable {
  id: string;
  model: GfxModel;
  box: Box;
}

function movables(std: BlockStdScope, ids?: string[]): {
  items: Movable[];
  problems: string[];
} {
  const gfx = std.get(GfxControllerIdentifier);
  const wanted = ids?.length ? new Set(ids) : null;
  const items: Movable[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const model of gfx.gfxElements as GfxModel[]) {
    const id = (model as unknown as { id?: string }).id;
    if (!id) continue;
    if (wanted && !wanted.has(id)) continue;
    seen.add(id);

    const flavour = (model as unknown as { flavour?: string }).flavour;
    if (flavour && OWNED_FLAVOURS.has(flavour)) {
      // Named rather than skipped: an agent that asked to tidy the board and got
      // a silent partial result will ask again.
      if (wanted) {
        problems.push(
          `${id} is part of the storyboard, so arranging it would renumber the film. `
          + 'Use board_reorder_shots for that.',
        );
      }
      continue;
    }
    /**
     * FRAMES AND CONNECTORS ARE NOT ARRANGED, they FOLLOW.
     *
     * A frame is a container that is supposed to sit under its contents, and a
     * connector has no position of its own — it is redrawn from its endpoints, so
     * moving the boxes it joins moves the arrow for free.
     */
    if (isLayoutInert(model)) continue;

    // DRAWN, not stored: a document's stored height can be half its text, and
    // arranging by it stacked a sheet over the document's lower third (30 Oct).
    const box = drawnBounds(model);
    if (!box || !box.w || !box.h) continue;
    items.push({ id, model, box });
  }

  for (const id of wanted ?? []) {
    if (!seen.has(id)) problems.push(`Nothing on the canvas with id ${id}.`);
  }
  return { items, problems };
}

/**
 * READING ORDER, which is the order the user's eye already uses.
 *
 * Top to bottom, then left to right — the same order `board_document` reads a
 * board in, and the same order `readCanvas` reports. Banded by row so that two
 * cards a few pixels apart vertically are not swapped by a rounding difference.
 */
function readingOrder(items: Movable[]): Movable[] {
  const BAND = 120;
  return [...items].sort((a, b) => {
    const rowA = Math.round(a.box.y / BAND);
    const rowB = Math.round(b.box.y / BAND);
    return rowA === rowB ? a.box.x - b.box.x : rowA - rowB;
  });
}

/**
 * The row width that produces the requested shape.
 *
 * `column` is 1 rather than 0 on purpose: `flow` places the first card before it
 * can wrap (`cursorX > at.x` is false), so a one-pixel budget yields exactly one
 * card per row — a column, with no second code path to keep in step.
 */
function rowWidthFor(as: ArrangeAs): number {
  if (as === 'row') return Number.MAX_SAFE_INTEGER;
  if (as === 'column') return 1;
  // grid / tidy: a block roughly three shot cards wide, so a cluster reads as a
  // block beside the film rather than a line across the board.
  return ROW_MAX_W;
}

/** Loose canvas blocks that say they are about this scene. */
function sceneScoped(std: BlockStdScope, sceneKey: string): string[] {
  const doc = std.store.doc.spaceDoc;
  const gfx = std.get(GfxControllerIdentifier);
  const out: string[] = [];
  for (const model of gfx.gfxElements as GfxModel[]) {
    const id = (model as unknown as { id?: string }).id;
    if (!id) continue;
    if (readBlockMeta(doc, id)?.sceneKey === sceneKey) out.push(id);
  }
  return out;
}

/** A scene's row on the board, or null when it has none (or the board is flat). */
function sceneRow(std: BlockStdScope, sceneKey: string): { sceneKey: string; y: number } | null {
  const plan = boardPlan(std);
  if (plan.flat) return null;
  return plan.rows.find(r => r.sceneKey === sceneKey) ?? null;
}

/**
 * ── TIDY = EVERY ITEM BACK TO ITS HOME (`board/homes.ts`) ───────────────────
 *
 * A bare tidy used to pour everything loose into one flow in the thinking
 * region, ordered by y-bands — so a scene's references were mixed with every
 * other scene's and with notes about nothing. Now each unit goes home:
 *
 *   • a block that names a scene with a row → that scene's SHELF, pictures and
 *     clips first, then tracks, each resized to the one tile (`metrics.ts`);
 *   • everything else → UNSORTED, one flow from its fixed top-left origin.
 *
 * NEVER a shot, never the screenplay (they are not units). A frame moves whole
 * with what it holds. IDEMPOTENT by construction: the order is exact reading
 * order and the tiles are already tiles, so a second tidy reproduces the first
 * and writes nothing — pinned by `arrange.test.ts`.
 */
function tidyHomes(std: BlockStdScope): ArrangeResult {
  const gfx = std.get(GfxControllerIdentifier);
  const doc = std.store.doc.spaceDoc;
  const plan = boardPlan(std);
  const units = layoutUnits(std);
  if (!units.length) return { moved: 0, problems: ['Nothing on the canvas could be arranged.'] };

  interface Item { unit: (typeof units)[number]; box: Box; size: { w: number; h: number }; audio: boolean }
  const shelves = new Map<string, Item[]>();
  const rest: Item[] = [];
  for (const unit of units) {
    const single = unit.models.length === 1 ? unit.models[0]! : null;
    const kind = single ? tileKindOf(std, single) : 'other';
    const size = tileFor(kind, unit.box);
    const item: Item = { unit, box: unit.box, size, audio: kind === 'audio' };
    const key = single ? readBlockMeta(doc, unit.id)?.sceneKey : undefined;
    const row = key && !plan.flat ? plan.rows.find(r => r.sceneKey === key) : undefined;
    if (row) shelves.set(key!, [...(shelves.get(key!) ?? []), item]);
    else rest.push(item);
  }

  const targets = new Map<Item, Box>();
  for (const [key, list] of shelves) {
    const row = plan.rows.find(r => r.sceneKey === key)!;
    const ordered = [
      ...byReadingOrder(list.filter(i => !i.audio)),
      ...byReadingOrder(list.filter(i => i.audio)),
    ];
    shelfLayout(ordered.map(i => i.size), { x: SHELF_X, y: row.y })
      .forEach((b, k) => targets.set(ordered[k]!, b));
  }
  if (rest.length) {
    const ordered = byReadingOrder(rest);
    const sizes = ordered.map(i => i.size);
    const w = bboxOf(flow(sizes, { x: 0, y: 0 }, { maxRowW: ROW_MAX_W }))!.w;
    let laid = flow(sizes, { x: UNSORTED_RIGHT - w, y: UNSORTED_TOP }, { maxRowW: ROW_MAX_W });
    // Only the storyboard can be in the way: every loose unit is being moved.
    const dy = batchClearance(laid, occupancy(std, { exclude: units.flatMap(u => u.models.map(m => (m as unknown as { id: string }).id)) }));
    if (dy) laid = laid.map(b => ({ ...b, y: b.y + dy }));
    laid.forEach((b, k) => targets.set(ordered[k]!, b));
  }

  let moved = 0;
  const problems: string[] = [];
  std.store.captureSync();
  std.store.transact(() => {
    for (const [item, to] of targets) {
      const sameSize = to.w === item.box.w && to.h === item.box.h;
      if (to.x === item.box.x && to.y === item.box.y && sameSize) continue;
      try {
        if (item.unit.models.length === 1 && !sameSize) {
          writeBlockBox(std, item.unit.id, to);
        } else {
          translateUnit(gfx as never, item.unit, to.x - item.box.x, to.y - item.box.y);
        }
        moved++;
      } catch (err) {
        problems.push(`${item.unit.id}: ${(err as Error)?.message ?? String(err)}`);
      }
    }
  });
  // A shelf taller than its row makes the row taller; one undo step with the tidy.
  if (shelves.size) relayoutShots(std, readShots(std).map(s => s.id), { capture: false });
  return { moved, problems, ...(!moved && !problems.length ? { alreadyTidy: true } : {}) };
}

/**
 * Arrange, and optionally frame.
 *
 * ONE TRANSACTION, so a tidy is ONE Ctrl+Z. A tidy the user cannot undo in a
 * single gesture is worse than a mess, because the mess was at least theirs.
 */
export function arrangeCanvas(std: BlockStdScope, req: ArrangeRequest): ArrangeResult {
  const gfx = std.get(GfxControllerIdentifier);
  const crud = std.get(EdgelessCRUDIdentifier);
  if (!gfx.surface) return { moved: 0, problems: ['The canvas is not ready yet.'] };
  if (std.store.readonly) {
    return { moved: 0, problems: ['This board is open read-only.'] };
  }

  const as: ArrangeAs = req.as ?? 'tidy';
  if (as === 'tidy' && !req.ids?.length && !req.sceneKey && !req.near && !req.inPlace
      && req.frame === undefined) {
    return tidyHomes(std);
  }
  /**
   * A SCENE'S OWN REFERENCES, when a scene was named and no ids were.
   *
   * Read off the blocks rather than taken from the caller: the agent does not have
   * to remember which of thirty pictures was for which scene, because each one
   * already says.
   */
  let ids = req.ids?.length ? req.ids : undefined;
  if (!ids && req.sceneKey) {
    ids = sceneScoped(std, req.sceneKey);
    /**
     * AN EMPTY SCOPE MUST REFUSE, NOT FALL BACK.
     *
     * `movables` treats an empty id list as "everything", which is right for a
     * bare tidy and catastrophic here: asking for one scene's references and
     * getting the WHOLE BOARD rearranged is the opposite of what was asked, and
     * the user would have no idea why their layout moved. Caught by a test that
     * exists for exactly this.
     */
    if (!ids.length) {
      return {
        moved: 0,
        problems: [
          `Nothing on the canvas says it is about ${req.sceneKey}. Place references with `
          + 'that sceneKey, or name the ids you mean.',
        ],
      };
    }
  }

  if (req.near && !ids?.length) {
    return {
      moved: 0,
      problems: ['near moves the items you name — pass their ids (or a sceneKey).'],
    };
  }
  if (req.near && ids?.includes(req.near.id)) {
    return { moved: 0, problems: [`${req.near.id} is the anchor; it cannot also be moved beside itself.`] };
  }
  if (req.near) {
    const r = resolveNear(std, req.near);
    if (!r.ok) return { moved: 0, problems: [r.message.replace(/, so it was placed.*$/, '.')] };
  }

  const found = movables(std, ids);
  const problems = [...found.problems];
  const items = readingOrder(found.items);

  if (!items.length) {
    problems.push('Nothing on the canvas could be arranged.');
    return { moved: 0, problems };
  }

  const sizes = items.map(i => ({ w: i.box.w, h: i.box.h }));
  const maxRowW = rowWidthFor(as);

  /**
   * IN PLACE means "keep this cluster where the user is looking at it" — so the
   * batch's own current top-left is the origin, and only its internal spacing
   * changes. `exclude` is the batch itself, or every member would be an obstacle
   * to itself and the whole cluster would slide down the board.
   */
  const current = bboxOf(items.map(i => i.box))!;
  /**
   * A SCENE'S REFERENCES LINE UP WITH THAT SCENE'S ROW.
   *
   * Same x as everything else in the thinking area — left of the script, out of
   * the grid's way — but at the row's own y, so scene 3's mood board sits beside
   * scene 3. That is the whole point of scoping: the board reads as the film with
   * its thinking alongside it, rather than as a film and a separate pile.
   *
   * Falls through to ordinary placement when the scene has no row yet (it is not
   * in the screenplay, or the slugline was rewritten) — a wrong row would be worse
   * than none.
   */
  // A scene's references go onto its SHELF whatever shape was asked for: the
  // shelf IS that scene's arrangement, and a row of them anywhere else would be
  // left behind the next time the row moves.
  const row = req.sceneKey && !req.inPlace && !req.near ? sceneRow(std, req.sceneKey) : null;

  let placedNear: PlacedNear | undefined;
  const nearPlan = req.near
    ? planPlacement(std, sizes, {
        item: { kind: kindOfItem(std, items[0]!.id) },
        near: req.near,
        exclude: items.map(i => i.id),
      })
    : null;
  if (nearPlan) {
    placedNear = nearPlan.placedNear ?? undefined;
    problems.push(...nearPlan.problems);
  }

  const slots = nearPlan
    ? nearPlan.boxes
    : req.inPlace
    ? reserveFlow(std, sizes, {
        at: { x: current.x, y: current.y },
        exclude: items.map(i => i.id),
        maxRowW,
      })
    : row
      ? shelfSlots(std, row, items)
      : reserveFlow(std, sizes, { exclude: items.map(i => i.id), maxRowW });

  let moved = 0;
  std.store.captureSync();
  std.store.transact(() => {
    items.forEach((item, i) => {
      const slot = slots[i];
      if (!slot) return;
      const resized = slot.w !== item.box.w || slot.h !== item.box.h;
      if (slot.x === item.box.x && slot.y === item.box.y && !resized) return;
      try {
        if (resized) writeBlockBox(std, item.id, slot);
        else writeBox(std, crud, item, slot);
        moved++;
      } catch (err) {
        problems.push(`${item.id}: ${(err as Error)?.message ?? String(err)}`);
      }
    });
  });

  if (row) relayoutShots(std, readShots(std).map(s => s.id), { capture: false });

  let frameId: string | undefined;
  if (req.frame !== undefined) {
    const placed = items.map((item, i) => slots[i] ?? item.box);
    frameId = makeFrame(std, crud, req.frame, placed, items.map(i => i.id)) ?? undefined;
    if (!frameId) problems.push('The frame could not be created.');
  }

  return { moved, frameId, problems, ...(placedNear ? { placedNear } : {}) };
}

/** A scene's references, on its shelf: tiles, pictures first, then tracks. */
function shelfSlots(std: BlockStdScope, row: { y: number }, items: Movable[]): Box[] {
  const kinds = items.map(i => tileKindOf(std, i.model));
  const order = items.map((_, k) => k).sort((a, b) =>
    Number(kinds[a] === 'audio') - Number(kinds[b] === 'audio')
    || items[a]!.box.y - items[b]!.box.y || items[a]!.box.x - items[b]!.box.x);
  const laid = shelfLayout(order.map(k => tileFor(kinds[k]!, items[k]!.box)), { x: SHELF_X, y: row.y });
  const out: Box[] = new Array(items.length);
  order.forEach((k, n) => { out[k] = laid[n]!; });
  return out;
}

/** The media kind a block records, for `near`'s section choice (a track beside lyrics). */
function kindOfItem(std: BlockStdScope, id: string): 'image' | 'video' | 'audio' {
  const k = readBlockMeta(std.store.doc.spaceDoc, id)?.kind;
  return k === 'audio' || k === 'video' ? k : 'image';
}

/**
 * Write one element's new box.
 *
 * A GROUP (a mind map) has an EMPTY `xywh` setter — its bounds are derived from
 * its children — so it is moved by translating `childElements`, which is what
 * BlockSuite's own drag does. Everything else takes the box directly; width and
 * height are preserved exactly, because arranging is about position and an
 * arrangement that also resized things would be a different, unasked-for edit.
 */
interface ElementWriter {
  updateElement(id: string, props: Record<string, unknown>): void;
}

function writeBox(
  std: BlockStdScope,
  crud: ElementWriter,
  item: Movable,
  slot: Box,
): void {
  const dx = slot.x - item.box.x;
  const dy = slot.y - item.box.y;
  const kids = (item.model as unknown as { childElements?: GfxModel[] }).childElements;

  if (Array.isArray(kids) && kids.length) {
    // All the way down: a member of a group may be a group itself.
    shiftModel(std.get(GfxControllerIdentifier) as never, item.model, dx, dy);
    return;
  }
  // The STORED size, unchanged: `item.box` may be a note's drawn height.
  const stored = boundsOf(item.model) ?? item.box;
  writeXywh(std, crud, item.id, { x: slot.x, y: slot.y, w: stored.w, h: stored.h });
}

function writeXywh(
  std: BlockStdScope,
  crud: ElementWriter,
  id: string,
  box: Box,
): void {
  const xywh = `[${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)},${Math.round(box.h)}]`;
  const surface = std.get(GfxControllerIdentifier).surface;
  if (surface?.getElementById(id)) {
    crud.updateElement(id, { xywh });
    return;
  }
  const block = std.store.getBlock(id);
  if (block) std.store.updateBlock(block.model, { xywh });
}

/**
 * A TITLED FRAME AROUND THE RESULT, and it OWNS what is inside it.
 *
 * `childElementIds` is the difference between a section and a rectangle that
 * happens to be behind some notes. `FrameBlockModel` supports membership
 * (`addChild`), and the board never set it — so every frame the agent drew was
 * decorative: the user dragged the section and the notes stayed where they were.
 *
 * `board_document` reads sections by geometric containment, which is why the
 * export kept working and the gap stayed invisible. Membership is what makes the
 * frame behave like the thing it looks like.
 */
function makeFrame(
  std: BlockStdScope,
  crud: { addBlock(flavour: string, props: Record<string, unknown>, parent: string): string | null },
  title: string,
  boxes: Box[],
  memberIds: string[],
): string | null {
  const gfx = std.get(GfxControllerIdentifier);
  const surface = gfx.surface;
  if (!surface) return null;

  const bounds = bboxOf(boxes);
  if (!bounds) return null;

  // Room for the frame's own title bar, which is drawn ABOVE its box.
  const PAD = CARD_GAP;
  const TITLE_H = 48;
  const box: Box = {
    x: bounds.x - PAD,
    y: bounds.y - PAD - TITLE_H,
    w: bounds.w + PAD * 2,
    h: bounds.h + PAD * 2 + TITLE_H,
  };

  let id: string | null = null;
  std.store.transact(() => {
    id = crud.addBlock(
      'affine:frame',
      {
        xywh: `[${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)},${Math.round(box.h)}]`,
        title: new Text(title || 'Section'),
      },
      surface.id,
    );
  });

  /**
   * ADOPTION AFTER THE TRANSACTION, never inside it.
   *
   * `store.getBlock(id)` returns UNDEFINED for a block created in a transaction
   * that is still open — models are materialised by a store observer, so the id is
   * real and the model is not there yet. Doing this inside the transact created
   * the frame and adopted nothing, silently.
   *
   * No `captureSync()` here or above: the frame and its membership merge into the
   * undo unit the arrangement already opened, so a tidy-and-frame is still one
   * Ctrl+Z.
   */
  if (id) adoptIntoFrame(std, id, memberIds);
  return id;
}

/** Exported for the tests: the shape a request produces, without a document. */
export function planArrangement(
  sizes: ReadonlyArray<{ w: number; h: number }>,
  as: ArrangeAs,
  at: { x: number; y: number } = { x: 0, y: 0 },
): Box[] {
  return flow(sizes, at, { maxRowW: rowWidthFor(as) });
}
