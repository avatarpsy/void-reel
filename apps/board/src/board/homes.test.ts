/**
 * EVERY ITEM HAS ONE HOME, AND IT MOVES WITH ITS SCENE.
 *
 * The founder's report: "the images, audio and other stuff must be organized
 * cleanly, it's currently struggling to organize". These pin the three rules
 * that fix it: a scene's media sits on its shelf beside its row, the shelf
 * rides with the row when a scene is added above, and a tidy puts everything
 * back home — and a second tidy has nothing to do.
 */
import { describe, expect, it } from 'vitest';

import { makeTestBoard, placeTestImage } from '../blocksuite/test-board';
import { SHELF_RIGHT, SHELF_X } from '../shot/layout';
import { boardPlan, createShots, readShots, relayoutShots, setShotFields } from '../shot/shots';
import { writeScript } from '../shot/screenplay-doc';
import { arrangeCanvas } from './arrange';
import { writeBlockMeta } from './board-meta';
import { readCanvas } from './canvas';
import { inShelfColumn, migrateOldHomes, placeOnShelf, shelfLayout, shelfMembers } from './homes';
import { planPlacement } from './near';
import { THINKING_EDGE, overlaps } from './space';

const box = (board: ReturnType<typeof makeTestBoard>, id: string) => {
  const i = readCanvas(board.std).find(c => c.id === id)!;
  return { x: i.x, y: i.y, w: i.w, h: i.h };
};

const TWO = [
  '## SEQUENCE 1 — MORNING',
  '',
  'INT. KITCHEN — DAY',
  'She fills the kettle.',
  '',
  'EXT. GARDEN — DAY',
  'Rain on the window.',
].join('\n');

const THREE = [
  '## SEQUENCE 1 — MORNING',
  '',
  'INT. HALL — DAY',
  'A coat on the hook.',
  '',
  'INT. KITCHEN — DAY',
  'She fills the kettle.',
  '',
  'EXT. GARDEN — DAY',
  'Rain on the window.',
].join('\n');

describe('shelfLayout — straight columns of one tile', () => {
  it('puts three tiles in a row, then wraps', () => {
    const t = { w: 240, h: 135 };
    const out = shelfLayout([t, t, t, t], { x: SHELF_X, y: 0 });
    expect(out.slice(0, 3).map(b => b.y)).toEqual([0, 0, 0]);
    expect(out[3]).toMatchObject({ x: SHELF_X, y: 135 + 24 });
    for (const b of out) expect(inShelfColumn(b)).toBe(true);
  });

  it('centres a narrow portrait tile in its slot, so the columns stay straight', () => {
    const out = shelfLayout([{ w: 180, h: 320 }, { w: 240, h: 135 }], { x: 0, y: 0 });
    expect(out[0].x).toBe(30);
    expect(out[1].x).toBe(264);
    // The row is as tall as its tallest tile.
    const next = shelfLayout([{ w: 180, h: 320 }, { w: 240, h: 135 }, { w: 240, h: 135 }, { w: 240, h: 72 }], { x: 0, y: 0 });
    expect(next[3].y).toBe(320 + 24);
  });
});

describe('a scene’s media lands on its shelf', () => {
  it('beside its row, not 1,300 units away', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const garden = boardPlan(board.std).rows[1]!;
    const placed = planPlacement(board.std, [{ w: 240, h: 135 }, { w: 240, h: 72 }], {
      item: { kind: 'image', sceneKey: garden.sceneKey },
    });
    expect(placed.shelf).toBe(garden.sceneKey);
    expect(placed.boxes[0]).toMatchObject({ x: SHELF_X, y: garden.y });
    for (const b of placed.boxes) {
      expect(b.x).toBeGreaterThanOrEqual(SHELF_X);
      expect(b.x + b.w).toBeLessThanOrEqual(SHELF_RIGHT);
    }
  });

  it('continues a tidy shelf instead of starting a new row for every item', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const kitchen = boardPlan(board.std).rows[0]!;
    const first = placeTestImage(board, `[${SHELF_X},${kitchen.y},240,135]`);
    writeBlockMeta(board.doc, first, { sceneKey: kitchen.sceneKey, kind: 'image' });
    const [next] = placeOnShelf(board.std, kitchen, [{ w: 240, h: 135 }]);
    expect(next).toMatchObject({ x: SHELF_X + 264, y: kitchen.y });
  });

  it('goes to Unsorted when it is about no scene', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const placed = planPlacement(board.std, [{ w: 240, h: 135 }], { item: { kind: 'image' } });
    expect(placed.placedNear?.reason).toBe('unsorted');
    expect(placed.boxes[0].x + placed.boxes[0].w).toBeLessThanOrEqual(THINKING_EDGE);
  });
});

describe('a shelf moves with its row', () => {
  it('rides down when a scene is added above, and a dragged-out one stays put', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const shots = createShots(board.std, board.surfaceId, ['A', 'B']);
    const [kitchen, garden] = boardPlan(board.std).rows;
    setShotFields(board.std, shots[0]!, { sceneKey: kitchen!.sceneKey });
    setShotFields(board.std, shots[1]!, { sceneKey: garden!.sceneKey });
    const gardenRow = boardPlan(board.std).rows.find(r => r.sceneKey === garden!.sceneKey)!;

    const onShelf = placeTestImage(board, `[${SHELF_X},${gardenRow.y},240,135]`);
    const dragged = placeTestImage(board, `[5000,${gardenRow.y},240,135]`);
    for (const id of [onShelf, dragged]) writeBlockMeta(board.doc, id, { sceneKey: garden!.sceneKey });
    const draggedBefore = box(board, dragged);

    // A scene added ABOVE — the rewrite that used to strand every reference.
    writeScript(board.std, board.surfaceId, THREE);
    shotsRelayout(board);

    const moved = boardPlan(board.std).rows.find(r => r.sceneKey === garden!.sceneKey)!;
    expect(moved.y).toBeGreaterThan(gardenRow.y);
    expect(box(board, onShelf).y).toBe(moved.y);
    expect(box(board, dragged)).toEqual(draggedBefore);
  });

  it('makes its row taller instead of spilling into the next scene', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const [kitchen] = boardPlan(board.std).rows;
    // Seven tiles: three rows of shelf on an EMPTY row (132 tall).
    const sizes = Array.from({ length: 7 }, () => ({ w: 240, h: 135 }));
    const boxes = placeOnShelf(board.std, kitchen!, sizes);
    boxes.forEach(b => {
      const id = placeTestImage(board, `[${b.x},${b.y},${b.w},${b.h}]`);
      writeBlockMeta(board.doc, id, { sceneKey: kitchen!.sceneKey, kind: 'image' });
    });
    shotsRelayout(board);
    const [k, g] = boardPlan(board.std).rows;
    const shelfBottom = Math.max(...boxes.map(b => b.y + b.h));
    expect(k!.y + k!.height).toBeGreaterThanOrEqual(shelfBottom);
    expect(g!.y).toBeGreaterThan(shelfBottom);
  });
});

/** What every structural write does (write-script, set-scene, delete-shot). */
function shotsRelayout(board: ReturnType<typeof makeTestBoard>) {
  relayoutShots(board.std, readShots(board.std).map(s => s.id));
}

describe('tidy puts everything home, and a second tidy does nothing', () => {
  it('files scene media onto shelves and the rest into Unsorted, never moves a shot, and is idempotent', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const shots = createShots(board.std, board.surfaceId, ['A', 'B', 'C']);
    const [kitchen, garden] = boardPlan(board.std).rows;
    setShotFields(board.std, shots[0]!, { sceneKey: kitchen!.sceneKey });
    setShotFields(board.std, shots[1]!, { sceneKey: garden!.sceneKey });

    const scattered = [
      ['[3000,4000,360,203]', kitchen!.sceneKey],
      ['[-5000,900,360,640]', kitchen!.sceneKey],
      ['[900,-2000,360,203]', garden!.sceneKey],
      ['[7000,300,360,203]', ''],
      ['[-400,2500,500,500]', ''],
    ] as const;
    const ids = scattered.map(([xywh, key]) => {
      const id = placeTestImage(board, xywh);
      writeBlockMeta(board.doc, id, { kind: 'image', ...(key ? { sceneKey: key } : {}) });
      return id;
    });
    const shotBoxes = () => readShots(board.std).map(s => box(board, s.id));
    const shotsBefore = shotBoxes();

    const first = arrangeCanvas(board.std, { as: 'tidy' });
    expect(first.problems).toEqual([]);
    expect(first.moved).toBe(5);

    const shelves = shelfMembers(board.std);
    expect(shelves.get(kitchen!.sceneKey)?.length).toBe(2);
    expect(shelves.get(garden!.sceneKey)?.length).toBe(1);
    for (const id of ids.slice(3)) {
      const b = box(board, id);
      expect(b.x + b.w).toBeLessThanOrEqual(THINKING_EDGE);
    }
    // One tile for every picture.
    for (const id of ids) expect(box(board, id).w).toBeLessThanOrEqual(240);
    // No two things on top of each other.
    const all = readCanvas(board.std).map(i => ({ id: i.id, b: { x: i.x, y: i.y, w: i.w, h: i.h } }));
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        expect(overlaps(all[i]!.b, all[j]!.b), `${all[i]!.id} × ${all[j]!.id}`).toBe(false);
      }
    }
    // Shots are only ever moved by the grid, and these rows did not change height.
    expect(shotBoxes()).toEqual(shotsBefore);

    const snapshot = ids.map(id => box(board, id));
    const second = arrangeCanvas(board.std, { as: 'tidy' });
    expect(second.moved).toBe(0);
    expect(ids.map(id => box(board, id))).toEqual(snapshot);
  });
});

describe('an old board makes room for the shelves, once', () => {
  it('moves the script left only when it is still at the old spot, and keeps old thinking intact', () => {
    const board = makeTestBoard();
    writeScript(board.std, board.surfaceId, TWO);
    const script = board.store.getBlocksByFlavour('voidspace:screenplay')[0]!;
    board.store.updateBlock(script.model, { xywh: '[-780,0,640,860]' });
    const a = placeTestImage(board, '[-1300,0,360,203]');
    const b = placeTestImage(board, '[-1300,260,360,203]');

    expect(migrateOldHomes(board.std)).toBe(true);
    const sx = JSON.parse((script.model.props as { xywh: string }).xywh)[0];
    expect(sx).toBe(-1612);
    // The old thinking cluster moved as ONE, into Unsorted.
    expect(box(board, b).y - box(board, a).y).toBe(260);
    expect(box(board, a).x).toBe(-1300 - 832);
    // And never again.
    expect(migrateOldHomes(board.std)).toBe(false);
  });
});
