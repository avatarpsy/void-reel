/**
 * What a shot must always be true of.
 *
 * These are the invariants the old frame-based model could not hold, which is
 * why it was replaced — so each test here names the failure it prevents rather
 * than restating the implementation.
 */
import { describe, expect, it } from 'vitest';

import { makeTestBoard } from '../blocksuite/test-board';
import { SHOT_GAP, SHOT_W, isFieldShown, trimWindow, type ShotMedia } from './model';
import {
  addMedia, createShots, deleteShot, moveMedia, readShot, readShots,
  normaliseShotTitles, putShotBack,
  relayoutShots, removeMedia, setMediaRole, setShotFields, shotAtPoint, tagMedia, trimMedia,
} from './shots';

function media(over: Partial<ShotMedia> = {}): Omit<ShotMedia, 'id'> {
  return {
    kind: 'image',
    role: 'reference',
    src: 'https://example.test/thumb.png',
    url: 'https://example.test/master.png',
    name: 'still.png',
    ...over,
  };
}

describe('shots', () => {
  it('lays new shots out left to right, and that order is the scene order', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['One', 'Two', 'Three']);

    const shots = readShots(board.std);
    expect(shots.map(s => s.title)).toEqual(['One', 'Two', 'Three']);
    // The PITCH, not the origin. Rows start past a gutter wide enough for the
    // act and sequence brackets now (`shot/layout.ts`); what has to hold is that
    // cards abut on a fixed grid in the order they were made.
    const xs = shots.map(s => s.x);
    expect(xs[1]! - xs[0]!).toBe(SHOT_W + SHOT_GAP);
    expect(xs[2]! - xs[1]!).toBe(SHOT_W + SHOT_GAP);
  });

  /**
   * The z-index trap that made shots unclickable, pinned.
   *
   * `generateIndex()` reads the layer manager's CURRENT state, and the manager
   * does not see a block until its transaction commits — so calling it once per
   * shot inside one transaction returned the SAME key every time and every shot
   * was tied in z-order.
   */
  it('gives every shot a distinct z-index, even when created in one batch', () => {
    const board = makeTestBoard();
    const ids = createShots(board.std, board.surfaceId, ['a', 'b', 'c', 'd']);
    const indexes = ids.map(id => (board.store.getBlock(id)!.model.props as { index: string }).index);
    expect(new Set(indexes).size).toBe(ids.length);
  });

  it('reorders by the given order, not by where the user dragged a panel', () => {
    const board = makeTestBoard();
    const [a, b, c] = createShots(board.std, board.surfaceId, ['A', 'B', 'C']);

    relayoutShots(board.std, [c, a, b]);
    expect(readShots(board.std).map(s => s.title)).toEqual(['C', 'A', 'B']);
  });

  /** "Put it back" after the video was updated and the page closed: no undo is left, only what the video kept. */
  it('a shot of a video comes back under its own id, in its own place, with its clip', () => {
    const board = makeTestBoard();
    const take = { id: 't1', status: 'ready', url: 'https://example.test/c.mp4', src: 'https://example.test/c.mp4' };
    for (const n of [4, 1, 2]) expect(putShotBack(board.std, board.surfaceId, `shot_${n}`, { title: `S${n}` })).toBe(true);
    expect(putShotBack(board.std, board.surfaceId, 'shot_3', {
      title: 'S3', voiceover: 'Cut fresh', durationSec: 4, chosenTakeId: 't1', takes: [take as never], media: [{ id: 'm1', ...media({ role: 'firstFrame' }) }],
    })).toBe(true);
    expect(readShots(board.std).map(s => s.id)).toEqual(['shot_1', 'shot_2', 'shot_3', 'shot_4']);
    const back = readShot(board.std, 'shot_3')!;
    expect(back).toMatchObject({ voiceover: 'Cut fresh', durationSec: 4, chosenTakeId: 't1' });
    expect([back.takes[0]!.url, back.media[0]!.role]).toEqual(['https://example.test/c.mp4', 'firstFrame']);

    // Out and back once more: the id is free again. One step undoes it.
    deleteShot(board.std, 'shot_3');
    expect(putShotBack(board.std, board.surfaceId, 'shot_3', { title: 'S3' })).toBe(true);
    board.store.undo();
    expect(readShots(board.std).map(s => s.id)).toEqual(['shot_1', 'shot_2', 'shot_4']);
  });
  it('puts back only a video shot that is not there', () => {
    const board = makeTestBoard();
    expect(putShotBack(board.std, board.surfaceId, 'shot_1', {})).toBe(true);
    expect(putShotBack(board.std, board.surfaceId, 'shot_1', { title: 'twice' })).toBe(false);
    expect(putShotBack(board.std, board.surfaceId, 'something', {})).toBe(false);
    expect(readShots(board.std)).toHaveLength(1);
  });

  it('closes the gap when a shot is deleted, so shot numbers stay contiguous', () => {
    /**
     * THE PROPERTY, NOT THE COORDINATES. This asserted `[0, SHOT_W + SHOT_GAP]`
     * and so encoded the old single-strip origin; the board now starts its rows
     * past a gutter wide enough for the act and sequence brackets
     * (`shot/layout.ts`). What has to stay true is what the test is named for —
     * no hole, and the pitch unchanged — and that survives any origin.
     */
    const board = makeTestBoard();
    const [, b] = createShots(board.std, board.surfaceId, ['A', 'B', 'C']);

    expect(deleteShot(board.std, b)).toBe(true);
    const xs = readShots(board.std).map(s => s.x);
    expect(xs).toHaveLength(2);
    expect(xs[1]! - xs[0]!).toBe(SHOT_W + SHOT_GAP);
  });

  /** A shot OWNS its media — the whole point of the rewrite. Deleting it takes
   *  its references with it, so nothing is left stranded on the canvas. */
  it('carries its media as props, and deleting the shot takes them with it', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    addMedia(board.std, id, media());
    addMedia(board.std, id, media({ kind: 'video', name: 'clip.mp4' }));

    expect(readShot(board.std, id)!.media).toHaveLength(2);
    deleteShot(board.std, id);
    expect(readShots(board.std)).toHaveLength(0);
    // Nothing else was created on the surface to be left behind.
    expect(board.store.getBlock(board.surfaceId)!.model.children).toHaveLength(0);
  });

  it('removes one reference by id without touching its neighbours', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const first = addMedia(board.std, id, media({ name: 'one.png' }))!;
    addMedia(board.std, id, media({ name: 'two.png' }));

    expect(removeMedia(board.std, id, first)).toBe(true);
    expect(readShot(board.std, id)!.media.map(m => m.name)).toEqual(['two.png']);
    // A second removal is a no-op, not a crash and not a silent success.
    expect(removeMedia(board.std, id, first)).toBe(false);
  });

  /**
   * A shot with two first frames is a contradiction the pipeline would have to
   * guess about, and guessing produces the wrong video with no visible cause.
   */
  it('demotes the previous holder when a slot role is reassigned', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const a = addMedia(board.std, id, media({ name: 'a.png' }))!;
    const b = addMedia(board.std, id, media({ name: 'b.png' }))!;

    setMediaRole(board.std, id, a, 'firstFrame');
    setMediaRole(board.std, id, b, 'firstFrame');

    const roles = Object.fromEntries(readShot(board.std, id)!.media.map(m => [m.name, m.role]));
    expect(roles).toEqual({ 'a.png': 'reference', 'b.png': 'firstFrame' });
  });

  it('leaves plain references alone when another is added — they are not exclusive', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    addMedia(board.std, id, media({ name: 'a.png' }));
    const b = addMedia(board.std, id, media({ name: 'b.png' }))!;
    setMediaRole(board.std, id, b, 'reference');

    expect(readShot(board.std, id)!.media.every(m => m.role === 'reference')).toBe(true);
  });

  /** Order is what a model receives as `@ref1`, `@ref2`, so it has to be the
   *  user's to change. */
  it('moves a reference within its list and clamps at the ends', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const a = addMedia(board.std, id, media({ name: 'a.png' }))!;
    addMedia(board.std, id, media({ name: 'b.png' }));
    addMedia(board.std, id, media({ name: 'c.png' }));

    expect(moveMedia(board.std, id, a, 2)).toBe(true);
    expect(readShot(board.std, id)!.media.map(m => m.name)).toEqual(['b.png', 'c.png', 'a.png']);
    // Already last: nothing to do, and it says so rather than reporting success.
    expect(moveMedia(board.std, id, a, 5)).toBe(false);
  });

  /**
   * A tag is written into a generation prompt beside an `@Image2`, so it has to
   * survive being a prompt token: no spaces, no capitals, no punctuation.
   */
  it('normalises a reference name into something a prompt can carry', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, media())!;

    tagMedia(board.std, id, m, { tag: '  My Co-Founder, Priya!  ', refKind: 'character' });
    const item = readShot(board.std, id)!.media[0];
    expect(item.tag).toBe('my-co-founder-priya');
    expect(item.refKind).toBe('character');
  });

  it('clears a name rather than storing an empty one', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, media())!;

    tagMedia(board.std, id, m, { tag: 'sarah' });
    tagMedia(board.std, id, m, { tag: '   ' });
    // Either named or not — no third state for the compile step to reason about.
    expect(readShot(board.std, id)!.media[0].tag).toBeUndefined();
  });

  it('sets a name and a kind independently', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, media())!;

    tagMedia(board.std, id, m, { refKind: 'location' });
    expect(readShot(board.std, id)!.media[0].refKind).toBe('location');
    expect(readShot(board.std, id)!.media[0].tag).toBeUndefined();

    tagMedia(board.std, id, m, { tag: 'kitchen' });
    expect(readShot(board.std, id)!.media[0].refKind).toBe('location');
    expect(readShot(board.std, id)!.media[0].tag).toBe('kitchen');
  });

  it('carries a per-shot model and length', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    // Unset by default: the agent is meant to ASK, and a silent default would
    // hide a shot nobody was ever asked about.
    expect(readShot(board.std, id)!.model).toBe('');
    expect(readShot(board.std, id)!.durationSec).toBe(0);

    setShotFields(board.std, id, { model: 'bytedance/seedance-2', durationSec: 8 });
    expect(readShot(board.std, id)!.model).toBe('bytedance/seedance-2');
    expect(readShot(board.std, id)!.durationSec).toBe(8);
  });

  it('writes the three fields the pipeline reads', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);

    setShotFields(board.std, id, {
      action: 'She turns to the window',
      voiceover: 'It had rained all week.',
      camera: 'Slow push in, 4s',
    });

    const shot = readShot(board.std, id)!;
    expect(shot.action).toBe('She turns to the window');
    expect(shot.voiceover).toBe('It had rained all week.');
    expect(shot.camera).toBe('Slow push in, 4s');
  });

  it('starts with no lines to say, and keeps the ones written', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    expect(readShot(board.std, id)!.lines).toBe('');

    setShotFields(board.std, id, { lines: 'Three things I wish I knew.' });
    const shot = readShot(board.std, id)!;
    expect(shot.lines).toBe('Three things I wish I knew.');
    // YOUR LINES is not narration: the voiceover stays empty.
    expect(shot.voiceover).toBe('');
  });

  it('reads a board made before YOUR LINES existed as having none', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    // Old Yjs docs have no `lines` key at all.
    const block = board.store.getBlock(id)!;
    board.store.updateBlock(block.model, { lines: undefined } as never);
    expect(readShot(board.std, id)!.lines).toBe('');
  });

  it('hit-tests a point against the panel that is actually under it', () => {
    const board = makeTestBoard();
    const [a, b] = createShots(board.std, board.surfaceId, ['A', 'B']);

    // Asked of the cards' OWN boxes rather than of coordinates the old single
    // strip happened to put them at.
    const box = (id: string) =>
      JSON.parse((board.store.getBlock(id)!.model.props as { xywh: string }).xywh) as number[];
    const [ax, ay] = box(a);
    const [bx, by] = box(b);

    expect(shotAtPoint(board.std, [ax + 10, ay + 10])).toBe(a);
    expect(shotAtPoint(board.std, [bx + 10, by + 10])).toBe(b);
    // The gap between panels belongs to neither — a drop there is open canvas.
    expect(shotAtPoint(board.std, [ax + SHOT_W + 10, ay + 10])).toBeNull();
  });

  /**
   * board_delete_shot is a SHOT verb. Handed any other id — a generated song,
   * a frame, the page root — it used to delete that block, because the only
   * check was "does a block with this id exist". A media card disappearing
   * with no trace in the canvas tools is exactly what that looks like.
   */
  it('refuses to delete anything that is not a shot', () => {
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['A']);
    const songId = board.store.addBlock(
      'affine:attachment',
      { name: 'BETTER ME', type: 'audio/mpeg', sourceId: 'vsmedia:song' },
      board.surfaceId,
    );
    expect(board.store.getBlock(songId)).toBeTruthy();

    expect(deleteShot(board.std, songId)).toBe(false);
    expect(board.store.getBlock(songId)).toBeTruthy();
    expect(deleteShot(board.std, board.surfaceId)).toBe(false);
    expect(board.store.getBlock(board.surfaceId)).toBeTruthy();
    expect(readShots(board.std)).toHaveLength(1);
  });

  /** A missing shot is a normal outcome (the user deleted it while the agent was
   *  thinking), so every mutator reports it rather than throwing. */
  it('reports a missing shot instead of throwing', () => {
    const board = makeTestBoard();
    expect(readShot(board.std, 'nope')).toBeNull();
    expect(deleteShot(board.std, 'nope')).toBe(false);
    expect(setShotFields(board.std, 'nope', { action: 'x' })).toBe(false);
    expect(addMedia(board.std, 'nope', media())).toBeNull();
    expect(setMediaRole(board.std, 'nope', 'm1', 'firstFrame')).toBe(false);
  });

  /**
   * THE size question, and the reason `shots.ts` edits its list in place.
   *
   * A board must stay small however much footage is on it, because media are
   * references and never bytes — this is what gets read off disk on open and
   * pushed to Storage on every save.
   *
   * The bound is deliberately just above what the incremental path costs
   * (~220 KB). Replacing the whole `media` array on each append — the obvious
   * way to write these helpers, and how they were written first — rewrites every
   * element every time and lands at 2.2 MB. This test is the thing that catches
   * that coming back.
   */
  it('stays in the kilobytes with fifty shots and a thousand references', async () => {
    const Y = await import('yjs');
    const board = makeTestBoard();
    const ids = createShots(
      board.std,
      board.surfaceId,
      Array.from({ length: 50 }, (_, i) => `Scene ${i + 1}`),
    );
    ids.forEach(id => {
      for (let i = 0; i < 20; i++) addMedia(board.std, id, media({ name: `ref-${i}.png` }));
    });

    expect(readShots(board.std).reduce((n, s) => n + s.media.length, 0)).toBe(1000);
    expect(Y.encodeStateAsUpdate(board.doc).byteLength).toBeLessThan(400_000);
  });
});

/**
 * TRIM — which seconds of a clip are the reference.
 *
 * The clamping rules live in `trimMedia` so nothing downstream has to wonder,
 * and each of these is a state that would otherwise reach compile and become a
 * cut nobody can see until the video comes back wrong.
 */
describe('trimMedia', () => {
  const clip = (over: Partial<ShotMedia> = {}) =>
    media({ kind: 'video', name: 'take.mp4', durationSec: 60, ...over });

  function withClip() {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, clip())!;
    return { board, id, m };
  }

  it('stores a window', () => {
    const { board, id, m } = withClip();
    expect(trimMedia(board.std, id, m, { inSec: 12.5, outSec: 16.5 })).toBe(true);
    const item = readShot(board.std, id)!.media[0];
    expect([item.inSec, item.outSec]).toEqual([12.5, 16.5]);
  });

  it('clamps an out-point past the end of the clip', () => {
    const { board, id, m } = withClip();
    trimMedia(board.std, id, m, { inSec: 50, outSec: 999 });
    const item = readShot(board.std, id)!.media[0];
    expect(item.outSec).toBe(60);
  });

  /** Dragging one handle past the other means "swap them", not "make a window
   *  that ends before it starts". */
  it('orders a reversed window instead of storing it backwards', () => {
    const { board, id, m } = withClip();
    trimMedia(board.std, id, m, { inSec: 40, outSec: 10 });
    const item = readShot(board.std, id)!.media[0];
    expect(item.inSec).toBe(10);
    expect(item.outSec).toBe(40);
  });

  /** A window covering the whole clip is NOT a trim. Storing it would make
   *  every untrimmed reference claim to be trimmed, and compile would emit a
   *  cut for something nobody cut. */
  it('treats a full-length window as no window at all', () => {
    const { board, id, m } = withClip();
    trimMedia(board.std, id, m, { inSec: 0, outSec: 60 });
    const item = readShot(board.std, id)!.media[0];
    expect(item.inSec).toBeUndefined();
    expect(item.outSec).toBeUndefined();
    expect(trimWindow(item).trimmed).toBe(false);
  });

  it('clears an end when given null, and keeps the other', () => {
    const { board, id, m } = withClip();
    trimMedia(board.std, id, m, { inSec: 10, outSec: 20 });
    trimMedia(board.std, id, m, { outSec: null });
    const item = readShot(board.std, id)!.media[0];
    expect(item.inSec).toBe(10);
    expect(item.outSec).toBeUndefined();
    // In-point only still counts as trimmed — it starts 10s in.
    expect(trimWindow(item).trimmed).toBe(true);
    expect(trimWindow(item).end).toBe(60);
  });

  it('records the duration whatever measured it', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, media({ kind: 'video', name: 'x.mp4' }))!;
    expect(readShot(board.std, id)!.media[0].durationSec).toBeUndefined();
    trimMedia(board.std, id, m, { durationSec: 42.345 });
    // Rounded — a trim bar does not need microseconds and the document does not
    // need the noise.
    expect(readShot(board.std, id)!.media[0].durationSec).toBe(42.35);
  });

  it('reports a missing reference rather than throwing', () => {
    const { board, id } = withClip();
    expect(trimMedia(board.std, id, 'nope', { inSec: 1 })).toBe(false);
  });
});

describe('usage notes', () => {
  it('stores a direction verbatim and clears it when emptied', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const m = addMedia(board.std, id, media({ kind: 'audio', name: 'sting.wav' }))!;

    const said = 'use this for the intro opener when the avatar says "hello everybody"';
    tagMedia(board.std, id, m, { note: said });
    // VERBATIM. It is an instruction in the user's words, and normalising it
    // the way a tag is normalised would change what they asked for.
    expect(readShot(board.std, id)!.media[0].note).toBe(said);

    tagMedia(board.std, id, m, { note: '   ' });
    expect(readShot(board.std, id)!.media[0].note).toBeUndefined();
  });
});

describe('graphic shots', () => {
  it('treats a shot written before graphics existed as a clip', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    const s = readShot(board.std, id)!;
    expect(s.kind).toBe('clip');
    expect(s.composition).toBe('');
    expect(s.compositionVars).toEqual({});
  });

  /**
   * THE BUG THIS PINS. `compositionVars` is backed by Yjs, so the store hands
   * back a REACTIVE PROXY — and `postMessage` structured-clones its argument,
   * which refuses a proxy. So the instant one shot carried a composition
   * variable, every digest crossing the iframe boundary died with "could not be
   * cloned" and `board_read` failed for the WHOLE board. Measured live before
   * the fix; the symptom names no field, so it is worth a test that does.
   */
  it('hands back composition variables as plain, structured-cloneable data', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    setShotFields(board.std, id, {
      kind: 'hyperframes',
      composition: 'stat-card',
      compositionVars: { stat: '92%', caption: 'quit by week two' },
    });

    const s = readShot(board.std, id)!;
    expect(s.kind).toBe('hyperframes');
    expect(s.compositionVars).toEqual({ stat: '92%', caption: 'quit by week two' });
    // The real assertion: it survives the boundary the agent bridge uses.
    expect(() => structuredClone(s.compositionVars)).not.toThrow();
    expect(structuredClone(s.compositionVars)).toEqual(s.compositionVars);
  });

  /** A copy, not a live view — mutating the read must not touch the document. */
  it('does not let a caller write into the document through the read', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    setShotFields(board.std, id, { compositionVars: { stat: '92%' } });

    const s = readShot(board.std, id)!;
    s.compositionVars.stat = 'tampered';
    expect(readShot(board.std, id)!.compositionVars.stat).toBe('92%');
  });

  /** The references are the user's work — switching kind must not rewrite them. */
  it('keeps the shot’s media and model when it becomes a graphic', () => {
    const board = makeTestBoard();
    const [id] = createShots(board.std, board.surfaceId, ['A']);
    addMedia(board.std, id, media({ role: 'firstFrame' }));
    setShotFields(board.std, id, { model: 'kling/v2-5-turbo-image-to-video-pro' });

    setShotFields(board.std, id, { kind: 'hyperframes', composition: 'stat-card' });
    const s = readShot(board.std, id)!;
    expect(s.media).toHaveLength(1);
    expect(s.media[0].role).toBe('firstFrame');
    expect(s.model).toBe('kling/v2-5-turbo-image-to-video-pro');
  });
});

describe('normaliseShotTitles', () => {
  /**
   * The card's badge says SHOT 1 and its title said "SCENE 1 — untitled", an
   * inch apart, beside a third control showing the real SCREENPLAY scene. The
   * title is not only a label — it is carried into compile — so leaving it
   * would ship a film whose shots are called scenes.
   */
  it('renames the string the old code minted, keeping the number', () => {
    const board = makeTestBoard();
    const [a, b] = createShots(board.std, board.surfaceId,
      ['SCENE 1 — untitled', 'SCENE 2 — untitled']);

    expect(normaliseShotTitles(board.std)).toBe(2);
    expect(readShot(board.std, a)!.title).toBe('Shot 1');
    expect(readShot(board.std, b)!.title).toBe('Shot 2');
  });

  it('never touches a title a person could have typed', () => {
    /**
     * THE LICENCE THIS FUNCTION HAS IS NARROW, and these are the cases that
     * define its edge. Rewriting somebody's own words would be far worse than
     * the inconsistency it exists to remove — so the pattern is anchored at
     * both ends and demands the em dash the old minting used.
     */
    const board = makeTestBoard();
    const kept = [
      'Scene 3 — the kitchen',
      'SCENE 12 — untitled draft',
      'my SCENE 1 — untitled',
      'SCENE 1 - untitled',
      'Shot 1',
      '',
    ];
    const ids = createShots(board.std, board.surfaceId, kept);

    expect(normaliseShotTitles(board.std)).toBe(0);
    ids.forEach((id, i) => expect(readShot(board.std, id)!.title).toBe(kept[i]));
  });

  it('does nothing on a board that has already been through it', () => {
    // It runs on every open, so it has to be free the second time — and it must
    // not keep marking the document dirty and re-syncing an unchanged board.
    const board = makeTestBoard();
    createShots(board.std, board.surfaceId, ['SCENE 1 — untitled']);
    expect(normaliseShotTitles(board.std)).toBe(1);
    expect(normaliseShotTitles(board.std)).toBe(0);
  });
});

describe('which written boxes the card shows', () => {
  it('always shows What happens; Narration only once it has words or was opened', () => {
    expect(isFieldShown('action', {}, false)).toBe(true);
    expect(isFieldShown('voiceover', {}, true)).toBe(false);
    expect(isFieldShown('voiceover', { voiceover: 'Hello' }, false)).toBe(true);
    expect(isFieldShown('voiceover', {}, false, new Set(['voiceover']))).toBe(true);
  });

  it('shows YOUR LINES only when it holds text', () => {
    expect(isFieldShown('lines', { lines: '' }, false)).toBe(false);
    expect(isFieldShown('lines', { lines: '   ' }, false)).toBe(false);
    expect(isFieldShown('lines', { lines: 'Hello' }, false)).toBe(true);
    // A board made before the field existed: no key, no takes key.
    expect(isFieldShown('lines', {}, false)).toBe(false);
  });

  it('keeps the legacy CAMERA box for shots that still hold text, never on a graphic', () => {
    expect(isFieldShown('camera', { camera: '' }, false)).toBe(false);
    expect(isFieldShown('camera', { camera: 'Slow push in' }, false)).toBe(true);
    expect(isFieldShown('camera', { camera: 'Slow push in' }, true)).toBe(false);
  });
});
