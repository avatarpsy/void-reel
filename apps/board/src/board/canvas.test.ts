/**
 * The open canvas, as the agent drives it.
 *
 * These run against a REAL `BlockStdScope` (see `test-board.ts`), so a green run
 * is evidence that BlockSuite accepted the props — which is the only thing worth
 * testing here. Every bug this file exists to catch was a prop shape BlockSuite
 * quietly ignored: an element that is created, is in the document, and paints
 * nothing.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { createShots } from '../shot/shots';
import {
  canvasDigest, clearOfOwned, drawOnCanvas, editCanvas, fitFramesToMembers, measureLabel, readCanvas,
  relaxOverlaps,
} from './canvas';
import { THINKING_EDGE, drawnBounds, overlaps } from './space';

describe('drawing on the open canvas', () => {
  it('creates a sticky note carrying its text', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'The opening has to earn the next ten seconds.', color: 'yellow' },
    ]);

    expect(r.problems).toEqual([]);
    expect(r.ids[0]).toBeTruthy();

    const note = readCanvas(board.std).find(i => i.id === r.ids[0]);
    expect(note?.kind).toBe('note');
    expect(note?.text).toContain('earn the next ten seconds');
  });

  it('turns bullets and headings in a note into real blocks', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: '# Risks\n- cost\n- timing\n1. first' },
    ]);

    const children = board.store.getBlock(r.ids[0]!)!.model.children;
    expect(children.map(c => c.flavour)).toEqual([
      'affine:paragraph', 'affine:list', 'affine:list', 'affine:list',
    ]);
    expect((children[0].props as { type: string }).type).toBe('h1');
    expect((children[3].props as { type: string }).type).toBe('numbered');
  });

  // 30 Oct long test: a reel script's timing table arrived as raw "| Time |" rows
  // and every "---" stayed on the page as three hyphens.
  it('turns a markdown table into a table block and "---" into a divider', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{
      kind: 'note',
      w: 1000,
      text: '# Reel script\n| Time | Spoken |\n| :--- | :--- |\n| 0-3s | **Hook** |\n| 3-8s | The turn |\n---\nDone.',
    }]);

    const children = board.store.getBlock(r.ids[0]!)!.model.children;
    expect(children.map(c => c.flavour)).toEqual([
      'affine:paragraph', 'affine:table', 'affine:divider', 'affine:paragraph',
    ]);
    const table = children[1].props as unknown as {
      rows: Record<string, { rowId: string; order: string }>;
      columns: Record<string, { columnId: string; order: string }>;
      cells: Record<string, { text: { toString(): string } }>;
    };
    const rows = Object.values(table.rows).sort((a, b) => (a.order < b.order ? -1 : 1));
    const cols = Object.values(table.columns).sort((a, b) => (a.order < b.order ? -1 : 1));
    expect(rows).toHaveLength(3);
    expect(cols).toHaveLength(2);
    const cell = (r: number, c: number) => table.cells[`${rows[r].rowId}:${cols[c].columnId}`].text.toString();
    expect(cell(0, 0)).toBe('Time');
    expect(cell(1, 1)).toBe('Hook');
    expect(cell(2, 1)).toBe('The turn');
    expect(readCanvas(board.std).find(i => i.id === r.ids[0])?.text).not.toContain('| :---');
  });

  it('creates shapes and text with the size it was given', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'shape', shape: 'ellipse', text: 'Awareness', x: 0, y: 0, w: 240, h: 120 },
      { kind: 'text', text: 'Funnel', x: 0, y: 200 },
    ]);

    expect(r.problems).toEqual([]);
    const items = readCanvas(board.std);
    const shape = items.find(i => i.id === r.ids[0]);
    expect(shape?.kind).toBe('shape');
    expect(shape?.w).toBe(240);
    expect(shape?.text).toBe('Awareness');
    expect(items.find(i => i.id === r.ids[1])?.kind).toBe('text');
  });

  /**
   * THE POINT OF A BATCH. A diagram is boxes AND the arrows between them, and an
   * agent cannot know the ids of things it has not created yet — so a connector
   * has to be able to name a sibling spec. Without this a flowchart is n round
   * trips and n undo steps.
   */
  it('lets a connector point at elements created in the same call', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { ref: 'a', kind: 'shape', text: 'Problem', x: 0, y: 0 },
      { ref: 'b', kind: 'shape', text: 'Solution', x: 400, y: 0 },
      { kind: 'connector', from: { ref: 'a' }, to: { ref: 'b' }, label: 'because' },
    ]);

    expect(r.problems).toEqual([]);
    expect(r.ids.every(Boolean)).toBe(true);
    expect(r.refs.a).toBe(r.ids[0]);

    const surface = board.std.get(GfxControllerIdentifier).surface!;
    const connector = surface.getElementById(r.ids[2]!) as unknown as
      | { source: { id?: string }; target: { id?: string } }
      | null;
    expect(connector?.source.id).toBe(r.ids[0]);
    expect(connector?.target.id).toBe(r.ids[1]);
  });

  /** A partly-wrong batch must leave the right parts standing and say what failed. */
  it('skips a bad spec rather than losing the whole batch', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'shape', text: 'kept', x: 0, y: 0 },
      { kind: 'connector', from: { id: 'nope' }, to: { x: 10, y: 10 } },
      { kind: 'shape', text: 'also kept', x: 300, y: 0 },
    ]);

    expect(r.ids[0]).toBeTruthy();
    expect(r.ids[1]).toBeNull();
    expect(r.ids[2]).toBeTruthy();
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('the start');
  });

  it('builds a whole mind map from one nested tree', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      {
        kind: 'mindmap',
        x: 0,
        y: 0,
        tree: {
          text: 'Launch',
          children: [
            { text: 'Story', children: [{ text: 'Cold open' }] },
            { text: 'Proof' },
          ],
        },
      },
    ]);

    expect(r.problems).toEqual([]);
    expect(r.ids[0]).toBeTruthy();
    // The element lays itself out into shapes — four nodes means four of them.
    const shapes = readCanvas(board.std).filter(i => i.kind === 'shape');
    expect(shapes.map(s => s.text).sort()).toEqual(['Cold open', 'Launch', 'Proof', 'Story']);
  });

  /**
   * A web page as a card. This also proves the bookmark block is registered,
   * which is what the toolbar's own Link button silently depended on — see
   * `contract.test.ts`.
   */
  it('puts a web link on the board as a card', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'link', url: 'https://example.test/the-ad', title: 'The ad that works', x: 0, y: 0 },
    ]);

    expect(r.problems).toEqual([]);
    expect(board.store.getBlock(r.ids[0]!)?.model.flavour).toBe('affine:bookmark');
  });

  it('refuses a link that is not an http url rather than making a dead card', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'link', url: 'not a url' }]);
    expect(r.ids[0]).toBeNull();
    expect(r.problems[0]).toContain('not an http(s) url');
  });

  /**
   * IT USED TO ASSERT "BELOW EVERY SHOT", and that was the weaker claim.
   *
   * Below the strip is not a region, it is a high-water mark: the storyboard grows
   * DOWN by a row per scene, so the next scene the user writes lands on whatever
   * was placed underneath it. A coordinate-less batch now goes into the thinking
   * region — x < 0, the one half-plane the grid (down) and the filmstrip (right)
   * can never reach. What the test's own name asks for is non-overlap, so that is
   * what it checks now.
   */
  it('places a batch clear of the filmstrip when it is given no coordinates', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A', 'B']);
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'thinking' }]);

    const note = readCanvas(board.std).find(i => i.id === r.ids[0])!;
    const shots = readCanvas(board.std).filter(i => i.kind === 'shot');
    for (const shot of shots) {
      expect(overlaps(note, shot)).toBe(false);
    }
    // And out of the grid's way for good, not merely below its current extent.
    expect(note.x + note.w).toBeLessThanOrEqual(THINKING_EDGE);
  });

  /** One gesture in, one gesture out — a diagram must not take nine undos. */
  it('is a single undo step however many elements it draws', () => {
    const board = makeTestBoard();
    drawOnCanvas(board.std, [
      { ref: 'a', kind: 'shape', text: 'one', x: 0, y: 0 },
      { ref: 'b', kind: 'shape', text: 'two', x: 300, y: 0 },
      { kind: 'connector', from: { ref: 'a' }, to: { ref: 'b' } },
    ]);
    expect(readCanvas(board.std)).toHaveLength(3);

    board.store.undo();
    expect(readCanvas(board.std)).toHaveLength(0);
  });
});

describe('reading the canvas', () => {
  /**
   * The board's own blocks are IN the picture, marked. Leaving them out meant the
   * agent thought the filmstrip's space was empty and drew on top of it.
   */
  it('reports shots as anchors, marked as owned', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['Cold open']);

    const shot = readCanvas(board.std).find(i => i.kind === 'shot');
    expect(shot).toBeTruthy();
    expect(shot?.owned).toBe(true);
    expect(shot?.text).toBe('Cold open');
  });

  it('lets a connector attach an idea to a shot', () => {
    const board = makeTestBoard();
    const [shotId] = createShots(board.std, board.surfaceId, ['Cold open']);
    const r = drawOnCanvas(board.std, [
      { ref: 'idea', kind: 'note', text: 'open on the hands', x: 0, y: 1200 },
      { kind: 'connector', from: { ref: 'idea' }, to: { id: shotId } },
    ]);
    expect(r.problems).toEqual([]);
    expect(r.ids[1]).toBeTruthy();
  });

  /**
   * The 400-character preview is right for "what is on this board" and wrong for
   * "turn what I wrote into a document" — the note somebody spent ten minutes on
   * is exactly the one that runs past it. Both halves are asserted because
   * dropping either loses something: without the cap a big board is a context
   * bomb, without `full` the user's own words are unreachable.
   */
  it('previews text by default and returns it whole on request', () => {
    const board = makeTestBoard();
    const long = 'x'.repeat(1200);
    drawOnCanvas(board.std, [{ kind: 'note', text: long }]);

    const preview = readCanvas(board.std).find(i => i.kind === 'note');
    expect(preview!.text.length).toBe(400);

    const full = readCanvas(board.std, { full: true }).find(i => i.kind === 'note');
    expect(full!.text.length).toBe(1200);
  });

  it('reads only the elements it is given ids for', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'keep me', x: 0, y: 0 },
      { kind: 'note', text: 'not me', x: 400, y: 0 },
    ]);

    const only = readCanvas(board.std, { ids: [r.ids[0]!] });
    expect(only).toHaveLength(1);
    expect(only[0]!.text).toContain('keep me');
  });
});

describe('the canvas digest', () => {
  /**
   * This is what rides in the agent's context on EVERY turn, so the two things
   * that matter are that it describes the thinking work and that it stays small.
   */
  it('counts loose items by kind and lists frame titles and note openings', () => {
    const board = makeTestBoard();
    drawOnCanvas(board.std, [
      { kind: 'frame', title: 'Options', x: 0, y: 0, w: 800, h: 600 },
      { kind: 'note', text: 'Hire someone\nand the rest of the body', x: 40, y: 900 },
      { kind: 'note', text: 'Do it myself', x: 400, y: 900 },
      { kind: 'shape', text: 'cost', x: 40, y: 1400 },
    ]);

    const d = canvasDigest(board.std);
    expect(d.total).toBe(4);
    expect(d.kinds.note).toBe(2);
    expect(d.kinds.shape).toBe(1);
    expect(d.frames).toEqual(['Options']);
    // First LINE only — the body belongs in a read, not in a per-turn summary.
    expect(d.notes).toContain('Hire someone');
    expect(d.notes.some(n => n.includes('rest of the body'))).toBe(false);
  });

  /**
   * Shots and the screenplay are reported in full alongside this. Counting them
   * here too makes a board look like it holds more than it does — a small lie
   * that surfaces as the agent describing work that is not there.
   */
  it('leaves the board\'s own blocks out of the count', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['Cold open', 'The turn']);
    drawOnCanvas(board.std, [{ kind: 'note', text: 'a thought', x: 0, y: 2000 }]);

    const d = canvasDigest(board.std);
    expect(d.total).toBe(1);
    expect(d.kinds.shot).toBeUndefined();
  });

  it('stays bounded as the board grows', () => {
    const board = makeTestBoard();
    drawOnCanvas(board.std, Array.from({ length: 60 }, (_, i) => ({
      kind: 'note' as const, text: `thought ${i}`, x: (i % 10) * 300, y: Math.floor(i / 10) * 300,
    })));

    const d = canvasDigest(board.std);
    expect(d.total).toBe(60);
    expect(d.notes.length).toBeLessThanOrEqual(24);
  });
});

describe('editing the canvas', () => {
  it('moves, resizes, recolours and deletes', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'shape', text: 'x', x: 0, y: 0, w: 100, h: 100 }]);
    const id = r.ids[0]!;

    expect(editCanvas(board.std, [{ id, op: 'move', x: 50, y: 60 }]).changed).toBe(1);
    let item = readCanvas(board.std).find(i => i.id === id)!;
    expect([item.x, item.y]).toEqual([50, 60]);

    expect(editCanvas(board.std, [{ id, op: 'resize', w: 300, h: 200 }]).changed).toBe(1);
    item = readCanvas(board.std).find(i => i.id === id)!;
    expect([item.w, item.h]).toEqual([300, 200]);

    expect(editCanvas(board.std, [{ id, op: 'color', fill: 'blue' }]).changed).toBe(1);
    expect(editCanvas(board.std, [{ id, op: 'delete' }]).changed).toBe(1);
    expect(readCanvas(board.std).find(i => i.id === id)).toBeUndefined();
  });

  it('replaces a note’s text rather than appending to it', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'first' }]);
    editCanvas(board.std, [{ id: r.ids[0]!, op: 'text', text: 'second' }]);

    const note = readCanvas(board.std).find(i => i.id === r.ids[0])!;
    expect(note.text).toBe('second');
  });

  /**
   * A shot has its own tools, its own validation and its own layout rule — the
   * filmstrip IS the compile order. A generic move would silently renumber the
   * film, so this refuses and names the tool to use instead.
   */
  it('refuses to move or delete a shot', () => {
    const board = makeTestBoard();
    const [shotId] = createShots(board.std, board.surfaceId, ['Cold open']);

    const moved = editCanvas(board.std, [{ id: shotId, op: 'move', x: 9999, y: 9999 }]);
    expect(moved.changed).toBe(0);
    expect(moved.problems[0]).toContain('board_update_shot');

    const deleted = editCanvas(board.std, [{ id: shotId, op: 'delete' }]);
    expect(deleted.changed).toBe(0);
    expect(readCanvas(board.std).some(i => i.id === shotId)).toBe(true);
  });

  /**
   * MODULE 2: `resize` with only a width (or without x and y) wrote NaN into
   * the box. BlockSuite read that as [0,0,0,0]: the card jumped to the origin
   * with no width, and the result still said `changed: 1`.
   */
  it('keeps the current value for every field a move or resize leaves out', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'shape', text: 'x', x: 120, y: 340, w: 200, h: 100 }]);
    const id = r.ids[0]!;
    const box = () => {
      const i = readCanvas(board.std).find(item => item.id === id)!;
      return [i.x, i.y, i.w, i.h];
    };

    expect(editCanvas(board.std, [{ id, op: 'resize', w: 500 }]).changed).toBe(1);
    expect(box()).toEqual([120, 340, 500, 100]);

    expect(editCanvas(board.std, [{ id, op: 'resize', h: 260 }]).changed).toBe(1);
    expect(box()).toEqual([120, 340, 500, 260]);

    expect(editCanvas(board.std, [{ id, op: 'move', y: 900 }]).changed).toBe(1);
    expect(box()).toEqual([120, 900, 500, 260]);

    // A resize may also say where; and the names a model reaches for first work.
    expect(editCanvas(board.std, [{ id, op: 'resize', x: 0, width: 640 } as never]).changed).toBe(1);
    expect(box()).toEqual([0, 900, 640, 260]);
  });

  it('refuses a move or resize with no usable number, and changes nothing', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'stay', x: 50, y: 60, w: 300, h: 200 }]);
    const id = r.ids[0]!;
    const xywh = () => (board.store.getBlock(id)!.model as unknown as { xywh: string }).xywh;
    const before = xywh();

    const resized = editCanvas(board.std, [{ id, op: 'resize' } as never]);
    expect(resized.changed).toBe(0);
    expect(resized.problems[0]).toMatch(/resize needs w and\/or h/);

    const moved = editCanvas(board.std, [{ id, op: 'move', x: Number.NaN } as never]);
    expect(moved.changed).toBe(0);
    expect(moved.problems[0]).toMatch(/move needs x and\/or y/);

    expect(xywh()).toBe(before);
    expect(xywh()).not.toContain('NaN');
  });

  it('names an id it cannot find instead of failing silently', () => {
    const board = makeTestBoard();
    const r = editCanvas(board.std, [{ id: 'ghost', op: 'delete' }]);
    expect(r.changed).toBe(0);
    expect(r.problems[0]).toContain('ghost');
  });

  /**
   * ONE UNKNOWN ID REFUSES THE WHOLE BATCH. Half-applying and answering ok is
   * how an agent believed it had edited a note that was not there.
   */
  it('applies nothing when any id in the batch is missing', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'shape', text: 'x', x: 0, y: 0, w: 100, h: 100 }]);
    const id = r.ids[0]!;

    const result = editCanvas(board.std, [
      { id, op: 'move', x: 500, y: 600 },
      { id: 'ghost-1', op: 'delete' },
      { id: 'ghost-2', op: 'text', text: 'lost' },
    ]);

    expect(result.changed).toBe(0);
    expect(result.missing).toEqual(['ghost-1', 'ghost-2']);
    expect(result.problems[0]).toMatch(/ghost-1, ghost-2.*No changes were made/);
    const item = readCanvas(board.std).find(i => i.id === id)!;
    expect([item.x, item.y]).toEqual([0, 0]);
  });
});

/**
 * LAYOUT — nothing may land on top of anything else.
 *
 * The failure this pins came off a real board: a year of journal entries laid
 * out as a timeline, where the month notes auto-grew from the ~100px the agent
 * assumed to 284px, and the mind map and summary note placed below them were
 * drawn straight through. Neither size is knowable when the call is written, so
 * no amount of better prompting fixes it — the board has to resolve it.
 */
describe('overlap resolution', () => {
  // NOTES are what moves — a shape is placed at a size the agent chose, and
  // an explicit position is a decision the pass must not overrule.
  it('pushes a colliding element DOWN, never sideways', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'first', x: 0, y: 0, w: 400, h: 300 },
      { kind: 'note', text: 'second', x: 0, y: 100, w: 400, h: 300 },
    ]);
    relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    const items = readCanvas(board.std);
    const a = items.find(i => i.text.includes('first'))!;
    const b = items.find(i => i.text.includes('second'))!;

    // Horizontal position carries the meaning on a canvas — a timeline, a
    // comparison — so it must survive untouched.
    expect(b.x).toBe(a.x);
    expect(b.y).toBeGreaterThanOrEqual(a.y + a.h);
  });

  it('leaves an already-clear layout exactly where it was', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'shape', text: 'a', x: 0, y: 0, w: 100, h: 100 },
      { kind: 'shape', text: 'b', x: 600, y: 0, w: 100, h: 100 },
    ]);
    const before = readCanvas(board.std).map(i => `${i.x},${i.y}`).sort();
    const moved = relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    expect(moved).toBe(0);
    expect(readCanvas(board.std).map(i => `${i.x},${i.y}`).sort()).toEqual(before);
  });

  /** A frame is a CONTAINER — it is supposed to sit under its contents. */
  it('never treats a frame as a collision', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'frame', title: 'Section', x: 0, y: 0, w: 1000, h: 800 },
      { kind: 'shape', text: 'inside', x: 100, y: 100, w: 200, h: 100 },
    ]);
    relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    // The shape stays inside the frame it was placed in.
    const inside = readCanvas(board.std).find(i => i.text === 'inside')!;
    expect(inside.y).toBe(100);
  });

  it('does not disturb what was already on the board', () => {
    const board = makeTestBoard();
    const first = drawOnCanvas(board.std, [{ kind: 'note', text: 'existing', x: 0, y: 0, w: 300, h: 200 }]);
    relaxOverlaps(board.std, first.ids.filter(Boolean) as string[]);

    const second = drawOnCanvas(board.std, [{ kind: 'note', text: 'newcomer', x: 0, y: 50, w: 300, h: 200 }]);
    relaxOverlaps(board.std, second.ids.filter(Boolean) as string[]);

    const items = readCanvas(board.std);
    // The incumbent holds its ground; the newcomer moves.
    expect(items.find(i => i.text.includes('existing'))!.y).toBe(0);
    const incumbent = items.find(i => i.text.includes('existing'))!;
    expect(items.find(i => i.text.includes('newcomer'))!.y)
      .toBeGreaterThanOrEqual(incumbent.y + incumbent.h);
  });

  it('resolves a chain rather than stopping at the first collision', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'x1', x: 0, y: 0, w: 300, h: 200 },
      { kind: 'note', text: 'x2', x: 0, y: 10, w: 300, h: 200 },
      { kind: 'note', text: 'x3', x: 0, y: 20, w: 300, h: 200 },
    ]);
    relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    const ys = readCanvas(board.std)
      .filter(i => /^x[123]/.test(i.text))
      .map(i => ({ t: i.text, y: i.y, h: i.h }))
      .sort((a, b) => a.t.localeCompare(b.t));
    expect(ys[1].y).toBeGreaterThanOrEqual(ys[0].y + ys[0].h);
    expect(ys[2].y).toBeGreaterThanOrEqual(ys[1].y + ys[1].h);
  });
});

/**
 * INLINE MARKDOWN. A model writes `**bold**` whether or not you ask it to, and
 * passed through as a plain string it renders as literal asterisks — the
 * cheapest possible way to make a generated board look unfinished.
 */
describe('note formatting', () => {
  it('turns **bold**, *italic* and `code` into real marks', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: '- **The pitch** outpaces the *life* and `code` too' },
    ]);

    const list = board.store.getBlock(r.ids[0]!)!.model.children[0];
    const deltas = (list.props as { text: { toDelta(): Array<{ insert: string; attributes?: Record<string, boolean> }> } })
      .text.toDelta();

    const bold = deltas.find(d => d.attributes?.bold);
    const italic = deltas.find(d => d.attributes?.italic);
    const code = deltas.find(d => d.attributes?.code);

    expect(bold?.insert).toBe('The pitch');
    expect(italic?.insert).toBe('life');
    expect(code?.insert).toBe('code');
    // And no asterisks survive into the rendered text.
    expect(deltas.map(d => d.insert).join('')).not.toContain('*');
  });

  it('leaves ordinary prose alone', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'just a sentence' }]);
    const p = board.store.getBlock(r.ids[0]!)!.model.children[0];
    const deltas = (p.props as { text: { toDelta(): Array<{ insert: string }> } }).text.toDelta();
    expect(deltas.map(d => d.insert).join('')).toBe('just a sentence');
  });
});

/**
 * THE LIMIT OF THE LAYOUT PASS — and it is the important half.
 *
 * The first version moved anything that collided, and replayed against a real
 * agent spec (a title, a subtitle and nine month cards at one y, evenly spaced,
 * with NO overlaps anywhere) it moved the title down 72px, the subtitle 161px,
 * and split the row into two heights. It destroyed a correct layout, which is
 * strictly worse than the overlap it was written to fix.
 */
describe('the layout pass leaves deliberate work alone', () => {
  /** The exact shape the agent sent for the journal arc. */
  function arc() {
    const els: Array<Record<string, unknown>> = [
      { kind: 'text', x: 60, y: 60, fontSize: 40, text: 'Eight months, one arc' },
      { kind: 'text', x: 62, y: 115, fontSize: 14, text: 'Nov 24 to Jul 30' },
    ];
    for (let i = 0; i < 9; i++) {
      els.push({ kind: 'shape', x: 90 + i * 130, y: 250, w: 105, h: 135, text: `M${i}` });
    }
    return els;
  }

  it('does not touch a hand-placed row of shapes', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, arc() as never);
    const moved = relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    expect(moved).toBe(0);
    const shapes = readCanvas(board.std).filter(i => i.kind === 'shape');
    expect(shapes).toHaveLength(9);
    // One row, one y — the thing the agent actually asked for.
    expect(new Set(shapes.map(s => s.y)).size).toBe(1);
    expect(shapes[0].y).toBe(250);
  });

  it('never moves text the agent positioned', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'Title', x: 60, y: 60 },
      { kind: 'text', text: 'Subtitle', x: 62, y: 70 },
    ]);
    relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    const texts = readCanvas(board.std).filter(i => i.kind === 'text');
    // Even overlapping, they stay: an explicit position is a decision.
    expect(texts.map(t => t.y).sort((a, b) => a - b)).toEqual([60, 70]);
  });

  /** A NOTE is the case the pass exists for — its height is not knowable. */
  it('still moves a note that grew into something', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'shape', text: 'fixed', x: 0, y: 0, w: 400, h: 300 },
      { kind: 'note', text: 'a note that landed on top of it', x: 0, y: 100, w: 400 },
    ]);
    relaxOverlaps(board.std, r.ids.filter(Boolean) as string[]);

    const items = readCanvas(board.std);
    const shape = items.find(i => i.kind === 'shape')!;
    const note = items.find(i => i.kind === 'note')!;
    expect(shape.y).toBe(0);                          // the fixed thing holds
    expect(note.y).toBeGreaterThanOrEqual(shape.y + shape.h);
  });
});

describe('an agent batch never lands on the storyboard', () => {
  /**
   * The reported failure: "the agent is overwriting a lot". A batch drawn with
   * EXPLICIT coordinates — which is every designed layout — ignored the shots,
   * the screenplay and the spine, because `freeOrigin` only applies when no
   * coordinates are given and `relaxOverlaps` moves only notes and mind maps.
   */
  it('moves a coordinate-bearing batch off the shot cards, into Unsorted', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A', 'B']);

    const shots = readCanvas(board.std).filter(i => i.owned);
    expect(shots.length).toBeGreaterThan(0);
    const stripBottom = Math.max(...shots.map(s => (s.y ?? 0) + (s.h ?? 0)));

    // Straight over the filmstrip, the way a landing-page layout arrives.
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'VOIDSPACE — NEW LANDING PAGE', x: 0, y: 0, w: 400, h: 40 },
      { kind: 'frame', title: '01 — THE HERO', x: 0, y: 80, w: 600, h: 400 },
      { kind: 'frame', title: '02 — THE HOOK', x: 700, y: 80, w: 600, h: 400 },
    ]);
    const made = r.ids.filter(Boolean) as string[];
    clearOfOwned(board.std, made);

    const items = readCanvas(board.std).filter(i => made.includes(i.id));
    expect(items.length).toBe(3);
    // Not below the whole board (twenty thousand units down on a long film):
    // into Unsorted, left of the script, clear of every shot.
    for (const it of items) expect(it.x! + it.w!).toBeLessThanOrEqual(THINKING_EDGE);
    for (const it of items) {
      for (const s of shots) expect(overlaps(it as never, s as never)).toBe(false);
    }
    expect(stripBottom).toBeGreaterThan(0);
  });

  it('moves the WHOLE batch by one offset, so the design survives', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A']);

    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'title', x: 0, y: 0, w: 400, h: 40 },
      { kind: 'frame', title: 'left', x: 0, y: 80, w: 600, h: 400 },
      { kind: 'frame', title: 'right', x: 700, y: 80, w: 600, h: 400 },
    ]);
    const made = r.ids.filter(Boolean) as string[];
    const before = readCanvas(board.std).filter(i => made.includes(i.id))
      .map(i => ({ id: i.id, x: i.x, y: i.y }));
    clearOfOwned(board.std, made);
    const after = readCanvas(board.std).filter(i => made.includes(i.id))
      .map(i => ({ id: i.id, x: i.x, y: i.y }));

    // Every member moved by the SAME offset, so the layout arrives intact.
    const dxs = after.map(a => a.x! - before.find(p => p.id === a.id)!.x!);
    const dys = after.map(a => a.y! - before.find(p => p.id === a.id)!.y!);
    expect(new Set(dxs).size).toBe(1);
    expect(new Set(dys).size).toBe(1);
    expect(dxs[0]).toBeLessThan(0);
  });

  it('leaves a batch alone when it was already clear of the strip', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A']);
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'well below', x: 0, y: 6000, w: 300, h: 200 },
    ]);
    const made = r.ids.filter(Boolean) as string[];
    const before = readCanvas(board.std).find(i => i.id === made[0])!.y;
    const moved = clearOfOwned(board.std, made);
    const after = readCanvas(board.std).find(i => i.id === made[0])!.y;
    expect(moved).toBe(0);
    expect(after).toBe(before);
  });

  /**
   * MODULE 2: a frame drawn AROUND the shots (`contains` the shot ids) pushed
   * every shot down to y 9552. The frame overlaps the strip by design; moving
   * it moved its members, which were the shots, and the next settle pass did
   * it again. Content never moves by itself.
   */
  it('never moves the shots when a frame is drawn around them', async () => {
    const board = makeTestBoard();
    const shotIds = createShots(board.std, board.surfaceId, ['A', 'B', 'C']);
    const where = () => readCanvas(board.std).filter(i => i.owned).map(i => [i.id, i.x, i.y]);
    const before = where();

    const r = drawOnCanvas(board.std, [
      { kind: 'frame', title: 'The shots', contains: shotIds.map(id => ({ id })) },
    ]);
    expect(r.problems).toEqual([]);
    await new Promise(res => setTimeout(res, 1000));

    expect(where()).toEqual(before);
    // And the frame went round them, where they are.
    const [fx, fy, fw, fh] = JSON.parse(
      (board.store.getBlock(r.ids[0]!)!.model as unknown as { xywh: string }).xywh,
    ) as number[];
    for (const s of readCanvas(board.std).filter(i => i.owned)) {
      expect(s.x!).toBeGreaterThanOrEqual(fx);
      expect(s.y!).toBeGreaterThanOrEqual(fy);
      expect(s.x! + s.w!).toBeLessThanOrEqual(fx + fw);
      expect(s.y! + s.h!).toBeLessThanOrEqual(fy + fh);
    }
  });

  it('moves a framed batch with its frame box, not without it', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A']);
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'n', text: 'inside', x: 100, y: 100, w: 300, h: 300 },
      { kind: 'frame', title: 'S', x: 0, y: 0, w: 600, h: 600, contains: [{ ref: 'n' }] },
    ]);
    const made = r.ids.filter(Boolean) as string[];
    const at = (id: string) => readCanvas(board.std).find(i => i.id === id)!;
    const noteBefore = at(made[0]).y!;
    const frameBefore = at(made[1]).y!;
    const noteX = at(made[0]).x!;
    const frameX = at(made[1]).x!;
    expect(clearOfOwned(board.std, made)).toBeGreaterThan(0);
    expect(at(made[0]).y! - noteBefore).toBe(at(made[1]).y! - frameBefore);
    expect(at(made[0]).x! - noteX).toBe(at(made[1]).x! - frameX);
    expect(at(made[1]).x! - frameX).toBeLessThan(0);
  });

  it('does nothing on a board with no storyboard on it', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'note', text: 'anywhere', x: 0, y: 0 }]);
    const made = r.ids.filter(Boolean) as string[];
    expect(clearOfOwned(board.std, made)).toBe(0);
  });
});

/**
 * ── THE COLUMN OF EMPTY BOXES ───────────────────────────────────────────────
 * Seven frames were drawn on a real brainstorm, each with `contains`, none with
 * coordinates — because the whole point of `contains` is that the caller does
 * not know where the members will end up. Every one was treated as an ordinary
 * unplaced element: given the next flow slot and the default 900x600. The board
 * came out as seven empty titled rectangles down the left, with every note they
 * were meant to gather sitting outside them.
 *
 * It is not fixable by asking the caller for coordinates. A frame wraps notes,
 * and a note's height is decided by AFFiNE after it renders — the same reason
 * `relaxOverlaps` exists.
 */
describe('a frame that names its members', () => {
  it('wraps them, with room for the title bar AFFiNE draws above the box', () => {
    const board = makeTestBoard();
    // Stored heights taller than their one word draws, so the drawn box IS the
    // stored box and the geometry can be checked exactly.
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'a', text: 'left', x: 0, y: 0, w: 400, h: 300 },
      { kind: 'note', ref: 'b', text: 'right', x: 600, y: 300, w: 400, h: 300 },
      { kind: 'frame', title: 'SECTION', contains: [{ ref: 'a' }, { ref: 'b' }] },
    ]);
    expect(r.problems).toEqual([]);

    const frameId = r.ids[2]!;
    expect(fitFramesToMembers(board.std, [{ frameId, memberIds: [r.ids[0]!, r.ids[1]!] }])).toBe(1);

    const box = JSON.parse(
      (board.store.getBlock(frameId)!.model as unknown as { xywh: string }).xywh,
    ) as number[];
    const [x, y, w, h] = box;
    // Members span x 0..1000, y 0..600. One pad all round, plus the title bar.
    expect(x).toBe(-56);
    expect(y).toBe(-56 - 48);
    expect(w).toBe(1000 + 112);
    expect(h).toBe(600 + 112 + 48);
  });

  /**
   * A note's stored height is often short of its text and is corrected when it
   * renders. A frame fitted to the STORED box looked right until the board was
   * opened again, and then the notes spilled out of its bottom edge.
   */
  it('wraps a note at the height it draws, not the height it stores', () => {
    const board = makeTestBoard();
    const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a note that is much taller than it says.`).join('\n\n');
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'a', text: long, x: 0, y: 0, w: 400, h: 100 },
      { kind: 'frame', title: 'SECTION', contains: [{ ref: 'a' }] },
    ]);
    const note = board.store.getBlock(r.ids[0]!)!.model;
    const drawn = drawnBounds(note)!;
    expect(drawn.h).toBeGreaterThan(100);

    fitFramesToMembers(board.std, [{ frameId: r.ids[1]!, memberIds: [r.ids[0]!] }]);
    const [, fy, , fh] = JSON.parse(
      (board.store.getBlock(r.ids[1]!)!.model as unknown as { xywh: string }).xywh,
    ) as number[];
    expect(fy + fh).toBeGreaterThanOrEqual(drawn.y + drawn.h);
  });

  /**
   * ── MODULE 2: TWO FRAMES DRAWN WITH `contains` CAME APART ────────────────
   * Both fitted frames start at the same placeholder box, and AFFiNE's frame
   * manager adopts every block created inside a frame's box. So the first
   * frame swallowed the second frame's notes, `contains` added them to the
   * second as well, and each note was listed by two frames. `group` answered
   * whichever registered first, so dragging a frame moved the wrong notes, and
   * which one it was could change on the next open.
   */
  it('puts each member in its own frame only', async () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'frame', ref: 'f1', title: 'ONE', contains: [{ ref: 'a' }, { ref: 'b' }] },
      { kind: 'frame', ref: 'f2', title: 'TWO', contains: [{ ref: 'c' }, { ref: 'd' }] },
      { kind: 'note', ref: 'a', text: 'a' },
      { kind: 'note', ref: 'b', text: 'b' },
      { kind: 'note', ref: 'c', text: 'c' },
      { kind: 'note', ref: 'd', text: 'd' },
    ]);
    const [f1, f2, a, b, c, d] = r.ids as string[];
    const held = (frameId: string) => Object.keys(
      (board.store.getBlock(frameId)!.model.props as { childElementIds?: Record<string, boolean> }).childElementIds ?? {},
    ).sort();
    const groupOf = (id: string) =>
      (board.std.get(GfxControllerIdentifier).getElementById(id) as unknown as { group?: { id: string } | null })?.group?.id;

    const check = () => {
      expect(held(f1)).toEqual([a, b].sort());
      expect(held(f2)).toEqual([c, d].sort());
      expect([a, b].map(groupOf)).toEqual([f1, f1]);
      expect([c, d].map(groupOf)).toEqual([f2, f2]);
    };
    check();
    // And still after the deferred settle passes.
    await new Promise(res => setTimeout(res, 1000));
    check();
  });

  it('takes a member out of the frame it was in when another frame claims it', () => {
    const board = makeTestBoard();
    const first = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'n', text: 'moving house', x: 0, y: 0, w: 300, h: 300 },
      { kind: 'frame', title: 'OLD', x: -100, y: -100, w: 600, h: 600, contains: [{ ref: 'n' }] },
    ]);
    const [noteId, oldFrame] = first.ids as string[];
    const second = drawOnCanvas(board.std, [
      { kind: 'frame', title: 'NEW', contains: [{ id: noteId }] },
    ]);
    const held = (frameId: string) => Object.keys(
      (board.store.getBlock(frameId)!.model.props as { childElementIds?: Record<string, boolean> }).childElementIds ?? {},
    );
    expect(held(second.ids[0]!)).toEqual([noteId]);
    expect(held(oldFrame)).toEqual([]);
  });

  /**
   * THE ACTUAL SYMPTOM. A derived frame must not take a slot in the flow, or it
   * pushes everything after it down by its default height and leaves a hole
   * where the empty box sits.
   */
  it('does not consume a flow slot, so nothing is pushed down behind it', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'a', text: 'a member', x: 0, y: 0, w: 400, h: 200 },
      { kind: 'frame', title: 'SECTION', contains: [{ ref: 'a' }] },
      { kind: 'note', text: 'unplaced, and it should not be 600px lower' },
    ]);

    const after = readCanvas(board.std).find(i => i.id === r.ids[2]);
    const frame = readCanvas(board.std).find(i => i.id === r.ids[1]);
    expect(after).toBeTruthy();
    // The default frame height is 600; the trailing note must not have been
    // shifted past it.
    expect((after!.y ?? 0) - (frame!.y ?? 0)).toBeLessThan(600);
  });

  /** A caller who DID give coordinates meant them — fitting is for the case
   *  where the information does not exist at authoring time. */
  it('leaves a frame that was given its own box alone', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', ref: 'a', text: 'inside', x: 100, y: 100, w: 200, h: 100 },
      { kind: 'frame', title: 'FIXED', x: 0, y: 0, w: 1200, h: 900, contains: [{ ref: 'a' }] },
    ]);
    const box = JSON.parse(
      (board.store.getBlock(r.ids[1]!)!.model as unknown as { xywh: string }).xywh,
    ) as number[];
    expect(box).toEqual([0, 0, 1200, 900]);
  });

  it('ignores a frame whose members have all gone', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [{ kind: 'frame', title: 'Empty', x: 0, y: 0 }]);
    expect(fitFramesToMembers(board.std, [{ frameId: r.ids[0]!, memberIds: ['gone'] }])).toBe(0);
  });
});

/**
 * ── A LABEL'S BOX HAS TO MATCH ITS TYPE ─────────────────────────────────────
 * MEASURED before this existed: every `text` element came out 260x40, at every
 * font size and every length. The renderer draws the glyphs anyway, so it looks
 * survivable — and then every layout decision downstream is made against a box
 * that is a fiction. Things land on top of titles, frames fit the wrong bounds,
 * and `relaxOverlaps` will not intervene because it trusts an author-sized
 * element. That was the "text overlapping text" report.
 */
describe('a text element is sized for what it says', () => {
  it('grows with the font size', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'THE QUIET WAR', fontSize: 56, x: 0, y: 0 },
      { kind: 'text', text: 'THE QUIET WAR', fontSize: 24, x: 0, y: 600 },
    ]);
    const items = readCanvas(board.std);
    const big = items.find(i => i.id === r.ids[0])!;
    const small = items.find(i => i.id === r.ids[1])!;

    expect(big.w!).toBeGreaterThan(small.w!);
    expect(big.h!).toBeGreaterThan(small.h!);
    // A 56px line cannot live in 40px of height.
    expect(big.h!).toBeGreaterThan(56);
    // And it is no longer the old constant.
    expect(big.w).not.toBe(260);
  });

  it('grows with the length of the words', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'Short', fontSize: 32, x: 0, y: 0 },
      { kind: 'text', text: 'A considerably longer label than that one', fontSize: 32, x: 0, y: 600 },
    ]);
    const items = readCanvas(board.std);
    expect(items.find(i => i.id === r.ids[1])!.w!)
      .toBeGreaterThan(items.find(i => i.id === r.ids[0])!.w!);
  });

  it('wraps to the width it was given, and reports the taller box', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'A considerably longer label than that one', fontSize: 32, w: 200, x: 0, y: 0 },
    ]);
    const t = readCanvas(board.std).find(i => i.id === r.ids[0])!;
    expect(t.w).toBe(200);
    // Constrained to 200px it must be several lines tall, not one.
    expect(t.h!).toBeGreaterThan(32 * 2);
  });

  it('still honours an explicit box', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'text', text: 'Pinned', fontSize: 48, x: 0, y: 0, w: 900, h: 300 },
    ]);
    const t = readCanvas(board.std).find(i => i.id === r.ids[0])!;
    expect([t.w, t.h]).toEqual([900, 300]);
  });

  /** The unit, directly — the numbers the layout depends on. */
  it('measures a title at roughly the size a person would draw it', () => {
    const m = measureLabel('THE QUIET WAR', 56);
    expect(m.w).toBeGreaterThan(350);
    expect(m.w).toBeLessThan(600);
    expect(m.h).toBeGreaterThan(56);
    expect(m.h).toBeLessThan(120);
  });
});

/**
 * Checked against the boxes AFFiNE itself settled on for real titles, read back
 * off a live board. Under-measuring is the dangerous direction — it puts the
 * next element on top of the words — so these assert we are never under.
 */
describe('measureLabel against boxes the browser really produced', () => {
  const cases: Array<[string, number, number]> = [
    ['THE QUIET WAR', 56, 491],
    ['UNIVERSE — REDO', 56, 670],
  ];
  for (const [text, size, actual] of cases) {
    it(`is close to ${actual}px for "${text}" and never wildly under`, () => {
      const w = measureLabel(text, size).w;
      expect(w).toBeGreaterThan(actual * 0.85);
      expect(w).toBeLessThan(actual * 1.45);
    });
  }

  it('makes capitals wider than lowercase', () => {
    expect(measureLabel('AAAAAAAA', 40).w).toBeGreaterThan(measureLabel('aaaaaaaa', 40).w);
  });

  it('gives a line enough height for its font', () => {
    expect(measureLabel('Anything', 56).h).toBeGreaterThan(56);
  });
});

/**
 * ── THE PASS HAS TO LOOK MORE THAN ONCE ─────────────────────────────────────
 * Measured on a live board: fourteen cards, four of them 19-45px ON TOP of the
 * card above. The pass had run, found nothing and done nothing — correctly, because
 * at two frames AFFiNE had not yet grown the notes. Every box it measured was
 * still the one the caller asked for, and those do not overlap.
 *
 * Two frames is not a property of the document; it is a guess about how long
 * rendering takes, and every way that guess is wrong makes it LATER.
 *
 * `relaxOverlaps` is called directly here, which is what the later settle passes
 * do — so this asserts the property the repeated pass exists to provide: cards
 * that grew after the fact still get separated.
 */
describe('cards that grow after they are placed still get separated', () => {
  it('pushes a card off one that grew underneath it', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'top', x: 0, y: 0, w: 400, h: 100 },
      { kind: 'note', text: 'below', x: 0, y: 140, w: 400, h: 100 },
    ]);

    // Simulate AFFiNE growing the first note AFTER the initial pass — which is
    // exactly what happened on the real board.
    const top = board.store.getBlock(r.ids[0]!)!.model as unknown as { xywh: string };
    top.xywh = '[0,0,400,300]';

    expect(relaxOverlaps(board.std, r.ids.filter((i): i is string => !!i))).toBeGreaterThan(0);

    const items = readCanvas(board.std);
    const a = items.find(i => i.id === r.ids[0])!;
    const b = items.find(i => i.id === r.ids[1])!;
    expect(b.y!, 'the lower card must clear the grown one').toBeGreaterThanOrEqual(a.y! + a.h!);
  });

  it('does nothing when there is nothing to fix, so repeating is free', () => {
    const board = makeTestBoard();
    const r = drawOnCanvas(board.std, [
      { kind: 'note', text: 'a', x: 0, y: 0, w: 400, h: 100 },
      { kind: 'note', text: 'b', x: 0, y: 400, w: 400, h: 100 },
    ]);
    const ids = r.ids.filter((i): i is string => !!i);
    relaxOverlaps(board.std, ids);
    expect(relaxOverlaps(board.std, ids)).toBe(0);
  });
});
