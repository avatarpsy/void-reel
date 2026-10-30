/**
 * New work goes in FREE space, measured at the size things are DRAWN.
 *
 * QA 29-30 Oct: a title and a note drawn at explicit coordinates landed on a
 * framed row of notes; a screenplay's spine was drawn across a frame at the
 * origin; a sheet card sat over the bottom third of a document whose stored
 * height was a hint, and stayed there after a rearrange.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { arrangeCanvas } from './arrange';
import { clearOfExisting, drawOnCanvas, readCanvas } from './canvas';
import { planPushBelow, pushBelowNote } from './grow-guard';
import { estimateNoteHeight, outlineOf } from './note-height';
import {
  type Box, THINKING_EDGE, batchClearance, crossesFrame, drawnBounds, overlaps, reserveFlow, shiftModel,
} from './space';
import { planRoom, makeRoomForStoryboard, storyboardFootprint } from './storyboard-room';
import { boardPlan } from '../shot/shots';
import { screenplayBlock, writeScript } from '../shot/screenplay-doc';
import { boundsOf } from './space';

const LONG_DOC = Array.from({ length: 30 }, (_, i) =>
  `## Section ${i + 1}\nThis paragraph explains why the positioning works for the audience, in two full sentences of ordinary length.`,
).join('\n');

function box(board: ReturnType<typeof makeTestBoard>, id: string): Box {
  const i = readCanvas(board.std).find(c => c.id === id)!;
  return { x: i.x, y: i.y, w: i.w, h: i.h };
}

describe('a note is as tall as its text, not its stored height', () => {
  it('estimates a one-word card near its measured 201px, and a long document far past its 1120 hint', () => {
    const card = estimateNoteHeight([{ kind: 'text', text: 'short' }], 400);
    expect(card).toBeGreaterThanOrEqual(201);
    expect(card).toBeLessThan(260);
    const doc = estimateNoteHeight(
      Array.from({ length: 60 }, (_, i) => ({ kind: i % 2 ? 'text' : 'heading', text: 'A line of ordinary prose that wraps once or twice on a page.' } as const)),
      800,
    );
    expect(doc).toBeGreaterThan(1120);
  });

  it('drawnBounds reports the text height for a note stored short', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: LONG_DOC, x: 0, y: 0, w: 800, h: 100 }]);
    const model = board.store.getBlock(r.ids[0]!)!.model;
    expect(boundsOf(model)!.h).toBe(100);
    expect(drawnBounds(model)!.h).toBe(estimateNoteHeight(outlineOf(model), 800));
    expect(drawnBounds(model)!.h).toBeGreaterThan(1500);
  });

  it('places a sheet-sized card BELOW the document, not over its lower part', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: LONG_DOC, x: 0, y: 0, w: 800, h: 1120 }]);
    const drawn = drawnBounds(board.store.getBlock(r.ids[0]!)!.model)!;
    const [slot] = reserveFlow(board.std, [{ w: 800, h: 500 }], { at: { x: 0, y: 1200 } });
    expect(slot.y).toBeGreaterThanOrEqual(drawn.y + drawn.h);
  });

  it('a rearrange spaces a document by its drawn height', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: LONG_DOC, x: -3000, y: 0, w: 800, h: 1120 },
      { kind: 'note', text: 'A card under it', x: -3000, y: 1200, w: 800, h: 200 },
    ]);
    const ids = r.ids as string[];
    arrangeCanvas(board.std, { ids, as: 'column', inPlace: true });
    const doc = drawnBounds(board.store.getBlock(ids[0])!.model)!;
    const card = box(board, ids[1]);
    expect(card.y).toBeGreaterThanOrEqual(doc.y + doc.h);
    // The stored size is never rewritten by an arrange.
    expect(box(board, ids[0]).h).toBe(1120);
  });
});

describe('a batch with coordinates lands clear of what was already there', () => {
  it('moves the whole batch below a note its content would cover, keeping its own layout', () => {
    const board = makeTestBoard();
    const old = drawOnCanvas(board.std, [{ kind: 'note', text: 'The 5am lie', x: 0, y: 0, w: 400, h: 300 }]);
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'Tea — 30s reel', x: 600, y: -120, fontSize: 32 },
      { kind: 'note', text: 'Logline', x: 20, y: 20, w: 400, h: 200 },
    ]);
    const ids = r.ids as string[];
    const t0 = box(board, ids[0]);
    const n0 = box(board, ids[1]);
    expect(clearOfExisting(board.std, ids)).toBeGreaterThan(0);
    const oldBox = drawnBounds(board.store.getBlock(old.ids[0]!)!.model)!;
    const t1 = box(board, ids[0]);
    const n1 = box(board, ids[1]);
    expect(overlaps(drawnBounds(board.store.getBlock(ids[1])!.model)!, oldBox)).toBe(false);
    expect(n1.x).toBe(n0.x);
    expect(t1.y - t0.y).toBe(n1.y - n0.y);
  });

  // Review 30 Oct: a label, shape or arrow drawn over an item annotates it.
  it('leaves annotations drawn over existing items where they were drawn', () => {
    const board = makeTestBoard();
    drawOnCanvas(board.std, [{ kind: 'note', text: 'old', x: 0, y: 0, w: 400, h: 300 }]);
    const only = drawOnCanvas(board.std, [
      { kind: 'text', text: 'this one', x: 20, y: 20 },
      { kind: 'shape', text: '!', x: 300, y: 200, w: 80, h: 80 },
    ]);
    const before = (only.ids as string[]).map(id => box(board, id));
    expect(clearOfExisting(board.std, only.ids as string[])).toBe(0);
    expect((only.ids as string[]).map(id => box(board, id))).toEqual(before);

    // With content in the batch, the content moves and the annotation stays.
    const mixed = drawOnCanvas(board.std, [
      { kind: 'text', text: 'see here', x: 40, y: 40 },
      { kind: 'note', text: 'new', x: 60, y: 60, w: 300, h: 200 },
    ]);
    const [label, note] = mixed.ids as string[];
    const l0 = box(board, label);
    const n0 = box(board, note);
    clearOfExisting(board.std, mixed.ids as string[]);
    expect(box(board, label)).toEqual(l0);
    expect(box(board, note).y).toBeGreaterThan(n0.y);
  });

  // Review 30 Oct: a new frame that adopts an existing note must never move it.
  it('never moves an existing note a new frame took in, and then leaves the batch put', () => {
    const board = makeTestBoard();
    const old = drawOnCanvas(board.std, [
      { kind: 'note', text: 'mine', x: 0, y: 0, w: 400, h: 300 },
      { kind: 'note', text: 'also mine', x: 2000, y: 0, w: 400, h: 300 },
    ]);
    const [mine, other] = old.ids as string[];
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'n', text: 'new beside it', x: 20, y: 400, w: 400, h: 200 },
      { kind: 'note', text: 'new on the other', x: 2020, y: 20, w: 300, h: 200 },
      { kind: 'frame', title: 'Section', contains: [{ id: mine }, { ref: 'n' }] },
    ]);
    const m0 = box(board, mine);
    const o0 = box(board, other);
    const ids = r.ids.filter(Boolean) as string[];
    const batch0 = ids.map(id => box(board, id));
    for (let pass = 0; pass < 3; pass++) expect(clearOfExisting(board.std, ids)).toBe(0);
    expect(box(board, mine)).toEqual(m0);
    expect(box(board, other)).toEqual(o0);
    expect(ids.map(id => box(board, id))).toEqual(batch0);
  });

  it('leaves a batch aimed at free space alone', () => {
    const board = makeTestBoard();
    drawOnCanvas(board.std, [{ kind: 'note', text: 'old', x: 0, y: 0, w: 400, h: 300 }]);
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'new', x: 2000, y: 0, w: 400, h: 200 }]);
    expect(clearOfExisting(board.std, r.ids as string[])).toBe(0);
  });

  it('does not let a card straddle the edge of an existing frame', () => {
    const frame = { x: 0, y: 0, w: 1200, h: 600 };
    expect(crossesFrame({ x: 100, y: 500, w: 400, h: 300 }, frame)).toBe(true);
    expect(crossesFrame({ x: 100, y: 100, w: 400, h: 300 }, frame)).toBe(false);
    expect(batchClearance([{ x: 100, y: 500, w: 400, h: 300 }], [], [frame])).toBeGreaterThanOrEqual(100 + 32);
  });

  it('tests members one by one: a note between two columns is not a collision', () => {
    const members = [{ x: 0, y: 0, w: 300, h: 200 }, { x: 700, y: 0, w: 300, h: 200 }];
    expect(batchClearance(members, [{ x: 350, y: 0, w: 300, h: 200 }])).toBe(0);
  });
});

describe('moving a group moves everything in it', () => {
  // Review 30 Oct: one level down left nested groups behind.
  it('shifts nested groups all the way down', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'shape', ref: 'a', text: 'a', x: 0, y: 0, w: 100, h: 100 },
      { kind: 'shape', ref: 'b', text: 'b', x: 200, y: 0, w: 100, h: 100 },
      { kind: 'shape', ref: 'c', text: 'c', x: 400, y: 0, w: 100, h: 100 },
      { kind: 'group', ref: 'inner', members: [{ ref: 'a' }, { ref: 'b' }] },
      { kind: 'group', ref: 'outer', members: [{ ref: 'inner' }, { ref: 'c' }] },
    ]);
    const [a, b, c, , outer] = r.ids as string[];
    expect(r.problems).toEqual([]);
    const gfx = board.std.get(GfxControllerIdentifier);
    const outerModel = gfx.getElementById(outer) as never;
    const before = [a, b, c].map(id => box(board, id).y);
    shiftModel(gfx as never, outerModel, 0, 100);
    expect([a, b, c].map(id => box(board, id).y)).toEqual(before.map(y => y + 100));
  });
});

describe('a growing note pushes what is under it down', () => {
  it('pushes an item it grows onto, and what that lands on, never sideways', () => {
    const before = { x: 0, y: 0, w: 800, h: 400 };
    const grown = { ...before, h: 900 };
    const moves = planPushBelow(before, grown, [
      { id: 'sheet', box: { x: 0, y: 500, w: 800, h: 500 } },
      { id: 'under-sheet', box: { x: 100, y: 1040, w: 300, h: 200 } },
      { id: 'beside', box: { x: 1000, y: 500, w: 300, h: 200 } },
    ]);
    expect(moves.get('sheet')).toBe(900 + 32 - 500);
    expect(moves.has('under-sheet')).toBe(true);
    expect(moves.has('beside')).toBe(false);
  });

  it('leaves something that already overlapped the note (a deliberate placement)', () => {
    const before = { x: 0, y: 0, w: 800, h: 400 };
    const moves = planPushBelow(before, { ...before, h: 900 }, [
      { id: 'sticker', box: { x: 600, y: 300, w: 200, h: 200 } },
    ]);
    expect(moves.size).toBe(0);
  });

  it('moves a real sheet-like card when the document text grows', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: '# Positioning\nShort for now.', x: -4000, y: 0, w: 800, h: 300 },
      { kind: 'note', text: 'Sheet stand-in', x: -4000, y: 400, w: 800, h: 300 },
    ]);
    const [docId, cardId] = r.ids as string[];
    const doc = board.store.getBlock(docId)!;
    const before = drawnBounds(doc.model);
    // Write a lot more text into the document, as the agent's edits do.
    for (let i = 0; i < 25; i++) {
      board.store.addBlock('affine:paragraph', {
        type: 'text',
        text: new Text('A long sentence that keeps going so the page grows well past where it started.'),
      }, docId);
    }
    expect(drawnBounds(doc.model)!.h).toBeGreaterThan(before!.h);
    expect(pushBelowNote(board.std, docId, before)).toBe(1);
    const grown = drawnBounds(doc.model)!;
    expect(box(board, cardId).y).toBeGreaterThanOrEqual(grown.y + grown.h);
  });
});

describe('the storyboard makes room when its script is first written', () => {
  it('footprint covers the script panel and each scene row with its labels', () => {
    const fp = storyboardFootprint(
      { rows: [{ sceneKey: 'a', sceneNumber: 1, heading: 'INT. KITCHEN', sequenceIndex: 0, actIndex: -1, shotIds: [], y: 0, height: 132 }],
        sequences: [], acts: [], place: new Map(), flat: false },
      { x: -780, y: 0, w: 640, h: 860 },
    );
    expect(fp.some(b => overlaps(b, { x: 100, y: 50, w: 300, h: 200 }))).toBe(true);
    expect(fp.some(b => overlaps(b, { x: -500, y: 300, w: 100, h: 100 }))).toBe(true);
    expect(fp.some(b => overlaps(b, { x: 3000, y: 0, w: 100, h: 100 }))).toBe(false);
  });

  it('moves loose work as one cluster to the left of the thinking edge', () => {
    const move = planRoom(
      [{ x: 0, y: -140, w: 1056, h: 300 }],
      [
        { id: 'frame', box: { x: 0, y: 0, w: 1200, h: 500 } },
        { id: 'far', box: { x: 5000, y: 0, w: 300, h: 300 } },
      ],
    )!;
    expect(move.ids).toEqual(['frame']);
    expect(0 + 1200 + move.dx).toBeLessThanOrEqual(THINKING_EDGE);
  });

  it('on a real board: the frame of notes at the origin moves, intact, out of the script rows', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'a', text: 'The 5am lie', x: 40, y: 60, w: 400, h: 200 },
      { kind: 'note', ref: 'b', text: 'What I post', x: 480, y: 60, w: 400, h: 200 },
      { kind: 'frame', title: 'Morning Routine', x: 0, y: 0, w: 920, h: 400, contains: [{ ref: 'a' }, { ref: 'b' }] },
    ]);
    const [a, b] = r.ids as string[];
    const a0 = box(board, a);
    const b0 = box(board, b);
    expect(screenplayBlock(board.std)).toBeNull();
    writeScript(board.std, board.surfaceId,
      'Title: Tea\n\n# SEQUENCE 1\n\nINT. KITCHEN - EVENING\n\nShe waits.\n\nINT. KITCHEN - LATER\n\nShe drinks.');
    const script = screenplayBlock(board.std)!;
    const moved = makeRoomForStoryboard(board.std, boardPlan(board.std), boundsOf(script));
    expect(moved).toBeGreaterThan(0);
    const a1 = box(board, a);
    const b1 = box(board, b);
    expect(a1.x + a1.w).toBeLessThanOrEqual(THINKING_EDGE);
    expect(b1.x - a1.x).toBe(b0.x - a0.x);
    expect(b1.y - a1.y).toBe(b0.y - a0.y);
    const fp = storyboardFootprint(boardPlan(board.std), boundsOf(script));
    expect(fp.some(f => overlaps(f, a1) || overlaps(f, b1))).toBe(false);
  });
});
