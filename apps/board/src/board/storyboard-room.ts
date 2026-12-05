/**
 * MAKE ROOM FOR THE STORYBOARD when its screenplay is first written.
 *
 * The storyboard has a fixed home: the screenplay left of the origin, scene rows
 * from x=0 with the spine's act, sequence and scene labels in the gutter
 * (`shot/layout.ts`, `ui/spine.ts`). A board that was used for thinking first
 * often has notes there already. QA, 29 Oct: a tea-reel script was written on a
 * board whose "Morning Routine" frame of notes sat at the origin, and the
 * "SEQUENCE 1 — THE SPEED" labels and scene rows were drawn straight across the
 * notes — unreadable, and the spine is an overlay no layout pass can see.
 *
 * So the first write of a screenplay moves whatever loose work stands in that
 * footprint, as ONE cluster with its arrangement intact (frames with their
 * contents), into the thinking region left of the script, the place the board
 * already keeps thinking (`THINKING_EDGE` in `space.ts`). Nothing is resized,
 * and the storyboard itself never moves.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import type { BlockStdScope } from '@blocksuite/std';

import {
  type Box, THINKING_EDGE, bboxOf, clearanceBelow, layoutUnits, overlaps, translateUnit,
} from './space';
import { GUTTER, SHELF_X, type BoardPlan } from '../shot/layout';
import { SHOT_GAP, SHOT_W } from '../shot/model';

/** Room above a row for the act and sequence labels the spine prints there. */
const LABEL_BAND = 140;
/** Air kept around the screenplay panel. */
const SCRIPT_PAD = 40;

/** Pure: the boxes the storyboard draws into, script panel included. */
export function storyboardFootprint(plan: BoardPlan, script: Box | null): Box[] {
  const out: Box[] = [];
  if (script) {
    out.push({
      x: script.x - SCRIPT_PAD, y: script.y - SCRIPT_PAD,
      w: script.w + SCRIPT_PAD * 2, h: script.h + SCRIPT_PAD * 2,
    });
  }
  for (const row of plan.rows) {
    // An empty row still prints its slugline and "no shots yet" past the gutter.
    const columns = Math.max(1, row.shotIds.length);
    // From the scene's SHELF (left of the spine) to the end of its shots.
    out.push({
      x: SHELF_X,
      y: row.y - LABEL_BAND,
      w: -SHELF_X + GUTTER + columns * (SHOT_W + SHOT_GAP),
      h: row.height + LABEL_BAND,
    });
  }
  return out;
}

export interface RoomMove { dx: number; dy: number; ids: string[] }

/**
 * Pure: how far to move the loose items that stand in the footprint.
 *
 * `units` are top-level things that move whole (a frame's box covers its
 * contents). Every unit that touches the footprint moves, by ONE offset: left
 * until the cluster's right edge is at `edge`, then down until it stands on
 * none of the units that stay.
 */
export function planRoom(
  footprint: readonly Box[],
  units: ReadonlyArray<{ id: string; box: Box }>,
  edge = THINKING_EDGE,
): RoomMove | null {
  const hit = units.filter(u => footprint.some(f => overlaps(u.box, f)));
  if (!hit.length) return null;
  const staying = units.filter(u => !hit.includes(u)).map(u => u.box);
  const cluster = bboxOf(hit.map(u => u.box))!;
  const dx = Math.min(0, Math.round(edge - (cluster.x + cluster.w)));
  const moved = { ...cluster, x: cluster.x + dx };
  // Clear of what is already in the thinking region, and of the storyboard.
  const dy = clearanceBelow(moved, [...staying, ...footprint]);
  return { dx, dy, ids: hit.map(u => u.id) };
}

/**
 * Move loose work out of the storyboard's footprint. Returns how many top-level
 * items moved (0 when there was nothing in the way).
 */
export function makeRoomForStoryboard(std: BlockStdScope, plan: BoardPlan, script: Box | null): number {
  if (std.store.readonly) return 0;
  const footprint = storyboardFootprint(plan, script);
  if (!footprint.length) return 0;

  const units = layoutUnits(std);
  const move = planRoom(footprint, units);
  if (!move || (!move.dx && !move.dy)) return 0;
  const moving = new Set(move.ids);

  const gfx = std.get(GfxControllerIdentifier);
  std.store.transact(() => {
    for (const u of units) {
      if (moving.has(u.id)) translateUnit(gfx as never, u, move.dx, move.dy);
    }
  });
  return moving.size;
}
