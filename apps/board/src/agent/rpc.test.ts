/**
 * The agent's wire, end to end.
 *
 * This layer had no tests and produced two live failures in one afternoon: a
 * digest that could not be structured-cloned (so `board_read` returned an error
 * for the WHOLE board the moment any shot had a composition variable), and an
 * attach that silently dropped the usage note it advertised accepting. Both are
 * invisible from the shot helpers below and from the page above — they only
 * exist at this boundary, which is exactly why it needs its own tests.
 *
 * Handlers are driven the way the parent page drives them: a `postMessage` in,
 * one reply out carrying the same `requestId`.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

/**
 * NO PARENT WINDOW IN A TEST, so the real `getParentToken` waits for an answer
 * that never comes. The document path bounds that wait now — see
 * `uploadDocument` — but eight seconds per call would still dominate this
 * suite, and what it would be measuring is the mock's absence.
 *
 * Returning null is also the honest shape: a signed-out board. The tests below
 * assert the document is still made and still downloaded when sharing fails,
 * which is the behaviour that matters and the one that was broken.
 */
vi.mock('../board/parent-auth', () => ({ getParentToken: async () => null }));

import { makeTestBoard, placeTestImage, type TestBoard } from '../blocksuite/test-board';
import { writeBlockMeta } from '../board/board-meta';
import { encodeMediaRef } from '../board/media-ref';
import { setBlockCatalogue } from '../shot/blocks';
import { setModelCatalogue, type ModelCaps } from '../shot/models';
import { installScreenplayFocus, type ScreenplayFocus } from '../ui/screenplay-focus';
import { installDocumentView, type DocumentView } from '../ui/document-view';
import { installDocumentFocus, type DocumentFocus } from '../ui/document-focus';
import { drawOnCanvas, readCanvas } from '../board/canvas';
import { READ_BUDGET_CHARS, READ_ONLY_RPC, UNSAVED_WARNING, fitDigest, installBoardRpc, withSaveState } from './rpc';

const SEEDANCE: ModelCaps = {
  id: 'bytedance/seedance-2',
  label: 'ByteDance Seedance 2',
  minDurationSec: 4,
  maxDurationSec: 15,
  allowedDurations: [4, 5, 8, 10, 12, 15],
  pricePerSec: { '1080p': 2.4 },
  nativeDialogue: true,
  nativeAudio: true,
  acceptsVoiceReference: true,
  supportsLastFrame: true,
  usesReferenceTags: true,
  referenceTagSyntax: 'Image',
  deliveryModes: ['reference', 'first-frame'],
  defaultDelivery: 'reference',
};

const BLOCKS = [
  { name: 'stat-card', tier: 'starter', fill: 'slots', slots: { stat: { kind: 'text' }, caption: { kind: 'text' } } },
  // A block that HOLDS footage, which is the case bake exists for.
  {
    name: 'video-hero', tier: 'starter', fill: 'slots', overlay: false,
    slots: { clip: { kind: 'video', sel: 'video.media' }, headline: { kind: 'text', sel: '.headline' } },
  },
  { name: 'my-lower-third', tier: 'user', fill: 'slots' },
  {
    name: 'browser-mockup', tier: 'starter', fill: 'slots',
    slots: {
      screenshot: { kind: 'image', sel: '.win img' },
      headline: { kind: 'text', sel: '.headline' },
    },
  },
];

let board: TestBoard;
let dispose: () => void;
/** The real focus overlay, so the screenplay handlers are exercised end to end
 *  rather than against a stub that cannot disagree with them. */
let focus: ScreenplayFocus | null = null;
let focusHost: HTMLElement | null = null;
let documentView: DocumentView | null = null;
let documentFocus: DocumentFocus | null = null;

/**
 * One RPC round trip, exactly as the page performs it.
 *
 * In the browser the request and the reply cross an iframe boundary. Here there
 * is one window, so this listener ALSO sees the request it just sent — same
 * requestId, no `ok`. Matching on the requestId alone resolved with the request
 * itself and every assertion read `undefined`. The reply always carries a
 * different `type` (`…-result`, or `voidspace:error`), which is the honest
 * discriminator.
 */
function call(type: string, args: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const requestId = `t${Math.random()}`;
    const timer = setTimeout(() => reject(new Error(`${type} never replied`)), 2000);
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { requestId?: string; type?: string };
      if (d?.requestId !== requestId || d.type === type) return;
      window.removeEventListener('message', onMsg);
      clearTimeout(timer);
      resolve(e.data);
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ type, requestId, ...args }, '*');
  });
}

beforeEach(() => {
  dispose?.();
  focus?.destroy();
  documentView?.destroy();
  documentFocus?.destroy();
  focusHost?.remove();
  board = makeTestBoard();
  setModelCatalogue([SEEDANCE], SEEDANCE.id);
  setBlockCatalogue(BLOCKS);
  dispose = installBoardRpc({
    workspace: board.workspace,
    store: board.store,
    std: board.std,
    doc: board.doc,
    host: board.std.host as unknown as HTMLElement,
    surfaceId: board.surfaceId,
    pageId: board.pageId,
    destroy: () => {},
  }, { screenplay: () => focus, document: () => documentView, documentFocus: () => documentFocus });

  focusHost = document.createElement('div');
  document.body.append(focusHost);
  documentView = installDocumentView({
    workspace: board.workspace,
    store: board.store,
    std: board.std,
    doc: board.doc,
    host: board.std.host as unknown as HTMLElement,
    surfaceId: board.surfaceId,
    pageId: board.pageId,
    destroy: () => {},
  }, focusHost);
  documentFocus = installDocumentFocus({
    workspace: board.workspace,
    store: board.store,
    std: board.std,
    doc: board.doc,
    host: board.std.host as unknown as HTMLElement,
    surfaceId: board.surfaceId,
    pageId: board.pageId,
    destroy: () => {},
  }, focusHost);
  focus = installScreenplayFocus({
    workspace: board.workspace,
    store: board.store,
    std: board.std,
    doc: board.doc,
    host: board.std.host as unknown as HTMLElement,
    surfaceId: board.surfaceId,
    pageId: board.pageId,
    destroy: () => {},
  }, focusHost);
});

describe('board_read', () => {
  it('returns a digest that survives postMessage — including composition variables', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A', 'B'] });
    expect(add.ok).toBe(true);

    await call('voidspace:board-set-composition', {
      shotId: add.shots[1].id,
      composition: 'stat-card',
      variables: { stat: '92%', caption: 'quit by week two' },
    });

    const read = await call('voidspace:board-read');
    expect(read.ok).toBe(true);
    // The reply ARRIVED, which is the assertion — a proxy in the payload makes
    // postMessage throw at the sender and nothing comes back at all.
    expect(read.shots[1].compositionVars).toEqual({ stat: '92%', caption: 'quit by week two' });
    expect(() => structuredClone(read)).not.toThrow();
  });

  it('reports the shot kind, so the agent stops offering a model for a title card', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    await call('voidspace:board-set-composition', { shotId: add.shots[0].id, composition: 'stat-card' });

    const read = await call('voidspace:board-read');
    expect(read.shots[0].kind).toBe('hyperframes');
    // A graphic has no model, so it must not inherit the board default.
    expect(read.shots[0].modelLabel).toBe('');
    expect(read.shots[0].estimatedCredits).toBe(0);
  });

  it('estimates the cost of a clip from its model and planned length', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    await call('voidspace:board-set-shot-model', {
      shotId: add.shots[0].id, model: SEEDANCE.id, durationSec: 8,
    });
    const read = await call('voidspace:board-read');
    expect(read.shots[0].estimatedCredits).toBeCloseTo(19.2, 5);
  });

  it('clears a Frames/References choice when the agent switches to a model that mixes them', async () => {
    const MAGI: ModelCaps = { ...SEEDANCE, id: 'sand-ai/magi-2', label: 'MAGI-2', inputModes: 'framesOrRefs' };
    setModelCatalogue([SEEDANCE, MAGI], SEEDANCE.id);
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = add.shots[0].id;
    const props = () => board.store.getBlock(shotId)!.model.props as { inputMode?: string };
    await call('voidspace:board-set-shot-model', { shotId, model: MAGI.id });
    board.store.updateBlock(board.store.getBlock(shotId)!.model, { inputMode: 'refs' });
    // Staying on a frames-or-references model keeps the choice.
    await call('voidspace:board-set-shot-model', { shotId, model: MAGI.id, durationSec: 8 });
    expect(props().inputMode).toBe('refs');
    await call('voidspace:board-set-shot-model', { shotId, model: SEEDANCE.id });
    expect(props().inputMode).toBe('');
  });

  it('carries the url of a ready take and of the chosen take, never of a running one', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = add.shots[0].id;
    const running = await call('voidspace:board-add-take', { shotId, status: 'running', url: '' });
    const ready = await call('voidspace:board-add-take', { shotId, status: 'ready', url: 'https://x/a.mp4' });
    const read = await call('voidspace:board-read', { detail: 'auto' });
    const takes = read.shots[0].takes;
    expect(takes.find((t: any) => t.id === running.takeId).url).toBeUndefined();
    expect(takes.find((t: any) => t.id === ready.takeId).url).toBe('https://x/a.mp4');
    expect(read.shots[0].chosenTakeUrl).toBe('https://x/a.mp4');
  });

  it('writes the person’s on-camera lines through update-shot and reads them back', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['Talk'] });
    const shotId = add.shots[0].id;
    expect((await call('voidspace:board-read')).shots[0].lines).toBe('');
    const res = await call('voidspace:board-update-shot', { shotId, lines: 'Hi, I am Nihar.' });
    expect(res.ok).toBe(true);
    const read = await call('voidspace:board-read');
    expect(read.shots[0].lines).toBe('Hi, I am Nihar.');
    // Narration is a different field and stays untouched.
    expect(read.shots[0].voiceover).toBe('');
  });

  it('board_choose_take answers with the url that now plays', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = add.shots[0].id;
    await call('voidspace:board-add-take', { shotId, status: 'ready', url: 'https://x/1.mp4' });
    const two = await call('voidspace:board-add-take', { shotId, status: 'ready', url: 'https://x/2.mp4' });
    const res = await call('voidspace:board-choose-take', { shotId, takeId: two.takeId });
    expect(res.chosenTakeId).toBe(two.takeId);
    expect(res.chosenTakeUrl).toBe('https://x/2.mp4');
  });

  it('fits a big board to the read budget, and `shotIds` brings any shot back whole', async () => {
    const titles = Array.from({ length: 70 }, (_, i) => `Shot ${i + 1}`);
    const add = await call('voidspace:board-add-shots', { titles });
    const long = 'A slow push in through rain-streaked glass, neon bleeding across the frame. '.repeat(12);
    for (const s of add.shots) {
      await call('voidspace:board-update-shot', { shotId: s.id, action: long, camera: long, voiceover: long });
      await call('voidspace:board-add-take', {
        shotId: s.id, status: 'ready', url: `https://x/${s.id}.mp4`, promptUsed: long,
      });
    }
    const full = await call('voidspace:board-read');
    expect(JSON.stringify(full).length).toBeGreaterThan(READ_BUDGET_CHARS);

    const read = await call('voidspace:board-read', { detail: 'auto' });
    expect(JSON.stringify(read).length).toBeLessThanOrEqual(READ_BUDGET_CHARS);
    expect(read.omitted).toMatch(/shotIds/);
    expect(read.shotCount).toBe(70);
    // The url of what plays survives every stage of trimming.
    expect(read.shots[0].chosenTakeUrl).toBe(`https://x/${add.shots[0].id}.mp4`);

    const one = await call('voidspace:board-read', { detail: 'full', shotIds: [add.shots[5].id] });
    expect(one.shots).toHaveLength(1);
    expect(one.shots[0].action.length).toBeGreaterThan(400);
    expect(one.shots[0].order).toBe(5);
  });

  it('a trimmed read still indexes EVERY shot by id, number and title', () => {
    const longUrl = `https://storage.googleapis.com/voidspace-x/${'a'.repeat(900)}.mp4`;
    const shots = Array.from({ length: 79 }, (_, i) => ({
      id: `shot-${i}`, order: i, title: `Shot ${i + 1}: ${'a long descriptive title '.repeat(4)}`,
      action: 'x'.repeat(500), takes: [{ id: `t${i}`, status: 'ready', url: longUrl }],
      chosenTakeUrl: longUrl, media: [], graphics: [], warnings: [],
    }));
    const read = fitDigest({ shots, script: {}, documents: [] });
    expect(JSON.stringify(read).length).toBeLessThanOrEqual(READ_BUDGET_CHARS);
    expect(read.shotsOmitted).toBeGreaterThan(0);
    expect(read.shots.length).toBeLessThan(79);
    expect(read.shotIndex).toHaveLength(79);
    expect(read.shotIndex!.map(r => r.id)).toEqual(shots.map(s => s.id));
    expect(read.shotIndex![73]).toMatchObject({ id: 'shot-73', n: 74 });
    expect(read.shotIndex![73].title.length).toBeLessThanOrEqual(40);
    expect(read.omitted).toMatch(/shotIndex/);
    expect(read.omitted).toMatch(/detail: "full"/);
  });

  it('leaves a small board exactly as it was', () => {
    const d = { shots: [{ id: 'a' }], script: {}, documents: [] };
    expect(fitDigest(d)).toBe(d);
  });
});

describe('board_attach_media', () => {
  /**
   * THE BUG THIS PINS. The tool schema advertises `tag`, `refKind` and `note`
   * on attach precisely so the agent does not need a second round trip for
   * "find a kitchen shot, call it sarah-kitchen, use it under the intro". The
   * handler accepted them and wrote only the tag, so the direction the user
   * gave out loud reached neither the scene doc nor the screenplay — and the
   * call still returned success.
   */
  it('stores the tag, the kind and the usage note given on the same call', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-attach-media', {
      shotId: add.shots[0].id,
      url: 'https://ex.test/sting.wav',
      kind: 'audio',
      name: 'sting.wav',
      role: 'sfx',
      tag: 'intro-sting',
      note: 'right as she says hello everybody',
    });

    const m = res.shots[0].media[0];
    expect(m.tag).toBe('intro-sting');
    expect(m.note).toBe('right as she says hello everybody');
    expect(m.role).toBe('sfx');
  });

  it('carries the note through to the compiled screenplay, not just the digest', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    await call('voidspace:board-attach-media', {
      shotId: add.shots[0].id,
      url: 'https://ex.test/sting.wav',
      kind: 'audio',
      name: 'sting.wav',
      role: 'sfx',
      note: 'right as she says hello everybody',
    });

    const out = await call('voidspace:board-compile-payload', { title: 'T', aspect: '9:16' });
    expect(out.screenplay).toContain('right as she says hello everybody');
    expect(out.shots[0].references[0].note).toBe('right as she says hello everybody');
  });
});

describe('board_set_composition', () => {
  it('naming a block implies the shot is a graphic', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-set-composition', {
      shotId: add.shots[0].id, composition: 'my-lower-third',
    });
    expect(res.shots[0].kind).toBe('hyperframes');
    expect(res.shots[0].composition).toBe('my-lower-third');
  });

  /**
   * A name the library does not have would render the built-in text card with
   * no warning — the user would see a plain caption where they asked for their
   * own block and have nothing to go on.
   */
  it('refuses a block name that is not in the library', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-set-composition', {
      shotId: add.shots[0].id, composition: 'not-a-real-block',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('unknown_block');
  });

  /**
   * SLOT VALUES BELONG TO THEIR BLOCK. The shim passes every key through
   * whether the new block declared it or not, so a leftover `stat` renders as
   * a number where the quote goes — and the drag path already cleared them, so
   * the same shot behaved differently depending on who changed it.
   */
  it('clears the old block’s slot values when the block changes', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const id = add.shots[0].id;
    await call('voidspace:board-set-composition', {
      shotId: id, composition: 'stat-card', variables: { stat: '92%' },
    });
    const swapped = await call('voidspace:board-set-composition', {
      shotId: id, composition: 'my-lower-third',
    });
    expect(swapped.shots[0].compositionVars).toEqual({});
  });

  it('keeps values that arrive WITH the new block — they are its own', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const id = add.shots[0].id;
    await call('voidspace:board-set-composition', {
      shotId: id, composition: 'stat-card', variables: { stat: '92%' },
    });
    const swapped = await call('voidspace:board-set-composition', {
      shotId: id, composition: 'my-lower-third', variables: { name: 'Sarah' },
    });
    expect(swapped.shots[0].compositionVars).toEqual({ name: 'Sarah' });
  });

  it('leaves values alone when the block is unchanged', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const id = add.shots[0].id;
    await call('voidspace:board-set-composition', {
      shotId: id, composition: 'stat-card', variables: { stat: '92%' },
    });
    const again = await call('voidspace:board-set-composition', {
      shotId: id, composition: 'stat-card',
    });
    expect(again.shots[0].compositionVars).toEqual({ stat: '92%' });
  });

  it('turns a graphic back into a clip without touching its references', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const id = add.shots[0].id;
    await call('voidspace:board-attach-media', {
      shotId: id, url: 'https://ex.test/a.jpg', kind: 'image', name: 'a.jpg', role: 'reference',
    });
    await call('voidspace:board-set-composition', { shotId: id, composition: 'stat-card' });
    const back = await call('voidspace:board-set-composition', { shotId: id, kind: 'clip' });

    expect(back.shots[0].kind).toBe('clip');
    expect(back.shots[0].media).toHaveLength(1);
  });
});

describe('board_block_catalog', () => {
  it('filters by what a block does, not only by its name', async () => {
    setBlockCatalogue([
      ...BLOCKS,
      { name: 'lt-clean-bar', tier: 'starter', tags: ['lower-third', 'overlay'] },
    ]);
    // 'lt-clean-bar' matches only on its TAG; the user's own block matches on
    // its name — and comes first, because a user block outranks a starter.
    const res = await call('voidspace:board-block-catalog', { q: 'lower-third' });
    expect(res.blocks.map((b: any) => b.name)).toEqual(['my-lower-third', 'lt-clean-bar']);
    // The whole installed catalogue, matched or not — so it tracks BLOCKS plus
    // the one this test adds, rather than a number somebody has to remember.
    expect(res.total).toBe(BLOCKS.length + 1);
    expect(res.matched).toBe(2);

    // And a term that only ever appears in a tag still finds it.
    const byTag = await call('voidspace:board-block-catalog', { q: 'overlay' });
    expect(byTag.blocks.map((b: any) => b.name)).toEqual(['lt-clean-bar']);
  });

  /**
   * A stock install ships 128 starter blocks. Truncating silently would read as
   * "that is the whole library" and the agent would stop looking.
   */
  it('says so when it truncates, rather than passing a slice off as the library', async () => {
    setBlockCatalogue(
      Array.from({ length: 80 }, (_, i) => ({ name: `b${String(i).padStart(3, '0')}`, tier: 'starter' })),
    );
    const res = await call('voidspace:board-block-catalog');
    expect(res.blocks).toHaveLength(60);
    expect(res.truncated).toBe(true);
    expect(res.matched).toBe(80);
    expect(res.note).toContain('Showing 60 of 80');
  });
});

describe('the user outranks the agent', () => {
  it('refuses a write computed from a stale read', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const staleRev = add.rev;
    // The user edits in the gap.
    await call('voidspace:board-update-shot', { shotId: add.shots[0].id, action: 'their edit' });

    const res = await call('voidspace:board-update-shot', {
      shotId: add.shots[0].id, action: 'the agent’s guess', expectRev: staleRev,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('board_changed');

    const read = await call('voidspace:board-read');
    expect(read.shots[0].action).toBe('their edit');
  });
});

/**
 * THE BLOCK IS THE CONTRACT.
 *
 * The preview shim passes every key through whether the block declared it or
 * not, so a typo renders the placeholder and looks exactly like the value never
 * arriving. The agent has to be told, in the same turn, what it got wrong AND
 * what the block actually takes.
 */
describe('slot validation', () => {
  it('drops a key the block never declared, and names the ones it does', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-set-composition', {
      shotId: add.shots[0].id,
      composition: 'browser-mockup',
      variables: { headline: 'Ship it.', headine: 'typo', stat: '92%' },
    });

    expect(res.ok).toBe(true);
    expect(res.ignoredKeys).toEqual(['headine', 'stat']);
    expect(res.accepted).toEqual(['headline']);
    // The message has to carry the real vocabulary or the agent guesses again.
    expect(res.note).toContain('screenshot (image)');
    expect(res.note).toContain('headline (text)');
    // And the good key still landed — a half-working call beats a refusal.
    expect(res.shots[0].compositionVars).toEqual({ headline: 'Ship it.' });
  });

  it('says nothing when every key is legal', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-set-composition', {
      shotId: add.shots[0].id, composition: 'stat-card', variables: { stat: '92%' },
    });
    expect(res.ignoredKeys).toBeUndefined();
    expect(res.shots[0].compositionVars).toEqual({ stat: '92%' });
  });

  /** The 26 baked-in designs declare nothing and must still accept values. */
  it('accepts anything for a block that declares no slots', async () => {
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-set-composition', {
      shotId: add.shots[0].id, composition: 'my-lower-third', variables: { anything: 'goes' },
    });
    expect(res.ignoredKeys).toBeUndefined();
    expect(res.shots[0].compositionVars).toEqual({ anything: 'goes' });
  });
});

/**
 * THE OPEN CANVAS over the wire.
 *
 * The drawing logic itself is pinned in `board/canvas.test.ts`. What only exists
 * at this boundary is the contract the agent sees: the rev guard, the batch cap,
 * and the fact that a partly-applied batch still reports success plus the
 * problems — so an agent that draws nine boxes and one bad arrow keeps the boxes
 * and knows why the arrow is missing.
 */
describe('the open canvas', () => {
  it('reads an empty canvas, and names the colours the drawing tool takes', async () => {
    const r = await call('voidspace:board-canvas-read');
    expect(r.ok).toBe(true);
    expect(r.items).toEqual([]);
    // The read teaches the write — a vocabulary the agent has to guess at is one
    // it will guess wrong.
    expect(r.colors).toContain('blue');
  });

  it('draws a diagram in one call and reports the refs back', async () => {
    const r = await call('voidspace:board-draw', {
      elements: [
        { ref: 'a', kind: 'shape', text: 'Problem', x: 0, y: 0 },
        { ref: 'b', kind: 'shape', text: 'Solution', x: 400, y: 0 },
        { kind: 'connector', from: { ref: 'a' }, to: { ref: 'b' } },
      ],
    });

    expect(r.ok).toBe(true);
    expect(r.created).toBe(3);
    expect(r.refs.a).toBe(r.ids[0]);
    expect(r.problems).toBeUndefined();

    const read = await call('voidspace:board-canvas-read');
    expect(read.count).toBe(3);
  });

  /** A reply that cannot be structured-cloned fails for the WHOLE call — the bug
   *  this file was written for. Every new handler has to be checked for it. */
  it('returns a canvas read that survives the iframe boundary', async () => {
    await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'thinking', x: 0, y: 0 }],
    });
    const r = await call('voidspace:board-canvas-read');
    expect(() => structuredClone(r)).not.toThrow();
  });

  it('keeps the good half of a batch and says what failed', async () => {
    const r = await call('voidspace:board-draw', {
      elements: [
        { kind: 'shape', text: 'kept', x: 0, y: 0 },
        { kind: 'connector', from: { id: 'ghost' }, to: { x: 10, y: 10 } },
      ],
    });

    expect(r.ok).toBe(true);
    expect(r.created).toBe(1);
    expect(r.problems).toHaveLength(1);
  });

  it('refuses an empty draw rather than reporting a no-op as success', async () => {
    const r = await call('voidspace:board-draw', { elements: [] });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('empty');
  });

  /** A board that gains 500 things at once is one nobody can review. */
  it('caps a batch and says so', async () => {
    const r = await call('voidspace:board-draw', {
      elements: Array.from({ length: 201 }, (_, i) => ({ kind: 'note', text: `n${i}` })),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('too_many');
  });

  it('edits and deletes through the wire', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'shape', text: 'x', x: 0, y: 0, w: 100, h: 100 }],
    });
    const id = drawn.ids[0];

    const moved = await call('voidspace:board-edit-canvas', {
      ops: [{ id, op: 'move', x: 250, y: 300 }],
    });
    expect(moved.changed).toBe(1);

    const read = await call('voidspace:board-canvas-read');
    expect(read.items[0].x).toBe(250);

    const gone = await call('voidspace:board-edit-canvas', { ops: [{ id, op: 'delete' }] });
    expect(gone.changed).toBe(1);
  });

  /**
   * DRAWING IS ADDITIVE, SO THE REVISION DOES NOT GUARD IT — and this test
   * asserted the opposite until a live board proved it wrong.
   *
   * `expectRev` exists to stop the agent overwriting a value the user changed
   * while it was thinking. A new note overwrites nothing, so there is nothing to
   * lose. Meanwhile `rev` counts EVERY document update rather than the user's
   * edits — a freshly opened, empty canvas already reported `rev: 444` — so
   * guarding a draw with it refused work on a board nobody had touched, twice in
   * one turn, at a full LLM round trip each.
   *
   * The guard still applies where it means something: see the `edit` and `shot`
   * cases below.
   */
  it('draws even from a stale read — nothing can be lost by adding', async () => {
    const before = (await call('voidspace:board-read')).rev;
    await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'a' }] });

    const r = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'b' }],
      expectRev: before,
    });
    expect(r.ok).toBe(true);
  });

  /**
   * A SHOT IS NOT CANVAS FURNITURE. The filmstrip order IS the compile order, so
   * a generic move would silently renumber the film.
   */
  it('reports shots as owned anchors and refuses to move one', async () => {
    await call('voidspace:board-add-shots', { titles: ['Cold open'] });
    const read = await call('voidspace:board-canvas-read');
    const shot = read.items.find((i: { kind: string }) => i.kind === 'shot');
    expect(shot.owned).toBe(true);

    const r = await call('voidspace:board-edit-canvas', {
      ops: [{ id: shot.id, op: 'move', x: 9999, y: 9999 }],
    });
    expect(r.changed).toBe(0);
    expect(r.problems[0]).toContain('board_update_shot');
  });
});

/**
 * THE SELECTION CHANNEL, and the media urls behind it.
 *
 * "Make me one like these" is the sentence the canvas exists to make sayable,
 * and every word of it except the style is carried by the selection. The urls
 * are the part that must NOT reach the model — they are long, signed, and burn
 * context — so they come back on this call, which the page makes, and never on
 * a canvas read.
 */
describe('selection', () => {
  it('reports nothing selected without inventing an answer', async () => {
    const r = await call('voidspace:board-selection');
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual([]);
    expect(r.mediaUrls).toEqual([]);
  });

  it('resolves named ids to full-quality urls, in the order asked for', async () => {
    const a = placeTestImage(board, '[0,1200,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/a-small.png', kind: 'image', mime: 'image/png' }),
    });
    const b = placeTestImage(board, '[400,1200,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/b-small.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, a, { kind: 'image', originalUrl: 'https://cdn.test/a-master.png' });
    writeBlockMeta(board.doc, b, { kind: 'image', originalUrl: 'https://cdn.test/b-master.png' });

    // Order follows the CALLER: a model takes references positionally, so
    // "use the first one for the style" only means anything if it survives.
    const r = await call('voidspace:board-selection', { ids: [b, a] });
    expect(r.mediaUrls).toEqual([
      'https://cdn.test/b-master.png',
      'https://cdn.test/a-master.png',
    ]);
  });

  /** The master, never the proxy — an image model handed a 320px thumbnail
   *  returns 320px worth of detail and the user blames the model. */
  it('hands over the master, not the variant the canvas draws', async () => {
    const id = placeTestImage(board, '[0,1200,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/proxy.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, id, { kind: 'image', originalUrl: 'https://cdn.test/MASTER.png' });

    const r = await call('voidspace:board-selection', { ids: [id] });
    expect(r.mediaUrls).toEqual(['https://cdn.test/MASTER.png']);
  });

  it('skips ids that are not media rather than returning holes', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'not media', x: 0, y: 2000 }],
    });
    const r = await call('voidspace:board-selection', { ids: [drawn.ids[0]] });
    expect(r.mediaUrls).toEqual([]);
  });

  it('carries selected ids on a canvas read too', async () => {
    const r = await call('voidspace:board-canvas-read');
    expect(Array.isArray(r.selectedIds)).toBe(true);
  });
});

describe('progress', () => {
  /** Generation runs in the parent and takes a minute; the user is looking at
   *  the board. A silent canvas reads as nothing having happened. */
  it('opens and closes a pending message by id', async () => {
    const started = await call('voidspace:board-progress', { id: 'g1', message: 'Generating…' });
    expect(started.ok).toBe(true);
    const done = await call('voidspace:board-progress', { id: 'g1', done: true });
    expect(done.ok).toBe(true);
  });

  it('refuses one with no id rather than leaking a toast nothing can close', async () => {
    const r = await call('voidspace:board-progress', { message: 'x' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('empty');
  });
});

/**
 * ATTACHING WHAT IS ALREADY ON THE BOARD.
 *
 * The hole this closes: the USER could drag a picture off the canvas onto a shot
 * and the AGENT could not do the same thing, because attaching took a url and a
 * canvas read deliberately withholds urls. So "put that one on scene 2" — about
 * a picture the agent had just generated and could see — was unanswerable.
 */
describe('attaching canvas media to a shot', () => {
  async function boardWithShotAndImage() {
    const shots = await call('voidspace:board-add-shots', { titles: ['Cold open'] });
    const canvasId = placeTestImage(board, '[0,1400,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/small.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, canvasId, {
      kind: 'image', originalUrl: 'https://cdn.test/master.png', name: 'the kitchen', mediaId: 'lib-9',
    });
    return { shotId: shots.shots[0].id, canvasId };
  }

  it('moves it into the shot, keeping the master url', async () => {
    const { shotId, canvasId } = await boardWithShotAndImage();
    const r = await call('voidspace:board-attach-media', { shotId, canvasId });

    expect(r.ok).toBe(true);
    expect(r.movedFromCanvas).toBe(canvasId);

    const shot = r.shots.find((s: { id: string }) => s.id === shotId);
    expect(shot.media).toHaveLength(1);
    expect(shot.media[0].name).toBe('the kitchen');
    // Library identity survives, or the compiled project cannot find the asset.
    expect(shot.media[0].mediaId).toBe('lib-9');

    // MOVED, like the drag: two of the same picture with no way to tell which
    // one the video uses is worse than one.
    const canvas = await call('voidspace:board-canvas-read');
    expect(canvas.items.some((i: { id: string }) => i.id === canvasId)).toBe(false);
  });

  it('can leave a copy behind when the same reference serves two scenes', async () => {
    const { shotId, canvasId } = await boardWithShotAndImage();
    await call('voidspace:board-attach-media', { shotId, canvasId, keepOnCanvas: true });

    const canvas = await call('voidspace:board-canvas-read');
    expect(canvas.items.some((i: { id: string }) => i.id === canvasId)).toBe(true);
  });

  it('honours a role the shot can legally hold', async () => {
    const { shotId, canvasId } = await boardWithShotAndImage();
    const r = await call('voidspace:board-attach-media', { shotId, canvasId, role: 'firstFrame' });
    expect(r.shots.find((s: { id: string }) => s.id === shotId).media[0].role).toBe('firstFrame');
  });

  it('names a canvas id that is not media instead of failing silently', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'not media', x: 0, y: 3000 }],
    });
    const r = await call('voidspace:board-attach-media', {
      shotId: shots.shots[0].id, canvasId: drawn.ids[0],
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('not media on the canvas');
  });

  it('refuses a call with neither a url nor a canvasId, and names both ways in', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const r = await call('voidspace:board-attach-media', { shotId: shots.shots[0].id });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('canvasId');
  });
});

/**
 * PROVENANCE — what made this picture.
 *
 * The difference between "that one, but warmer" being an EDIT and being a fresh
 * guess. It costs the user nothing, which is the point: no labelling, no
 * discipline. The board remembers instead.
 */
describe('provenance on canvas media', () => {
  it('reports the prompt and the references a generation used', async () => {
    const id = placeTestImage(board, '[0,1600,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/gen.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, id, {
      kind: 'image',
      originalUrl: 'https://cdn.test/gen.png',
      prompt: 'a scandinavian kitchen at dusk, warm practicals',
      referenceIds: ['ref-a', 'ref-b'],
      model: 'nano-banana',
    });

    const item = (await call('voidspace:board-canvas-read'))
      .items.find((i: { id: string }) => i.id === id);
    expect(item.prompt).toContain('scandinavian kitchen');
    expect(item.referenceIds).toEqual(['ref-a', 'ref-b']);
  });

  /** A read of a 200-item board must not carry 200 full prompts. */
  it('truncates the prompt on a list read', async () => {
    const id = placeTestImage(board, '[0,1800,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/long.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, id, { kind: 'image', prompt: 'x'.repeat(500) });

    const item = (await call('voidspace:board-canvas-read'))
      .items.find((i: { id: string }) => i.id === id);
    expect(item.prompt.length).toBeLessThanOrEqual(160);
  });

  it('says nothing about media that was simply dropped in', async () => {
    const id = placeTestImage(board, '[0,2000,320,180]', {
      sourceId: encodeMediaRef({ src: 'https://cdn.test/plain.png', kind: 'image', mime: 'image/png' }),
    });
    writeBlockMeta(board.doc, id, { kind: 'image', originalUrl: 'https://cdn.test/plain.png' });

    const item = (await call('voidspace:board-canvas-read'))
      .items.find((i: { id: string }) => i.id === id);
    expect(item.prompt).toBeUndefined();
    expect(item.referenceIds).toBeUndefined();
  });
});

/**
 * THE SCREENPLAY AT PAGE SIZE, driven by the agent.
 *
 * The reason the chat stays on screen in focus mode is that "tighten scene four,
 * then send me the PDF" is one sentence and should be one exchange.
 */
describe('screenplay focus and export', () => {
  it('opens and closes the page view', async () => {
    const opened = await call('voidspace:board-screenplay', { action: 'open' });
    expect(opened.ok).toBe(true);
    expect(opened.open).toBe(true);

    const closed = await call('voidspace:board-screenplay', { action: 'close' });
    expect(closed.ok).toBe(true);
    expect(closed.open).toBe(false);
  });

  it('defaults to opening', async () => {
    const r = await call('voidspace:board-screenplay', {});
    expect(r.open).toBe(true);
  });

  /**
   * THE REPLY SAYS WHAT HAPPENED. Export used to hand the page to the user's
   * own print dialog, and the reply said so — and went on saying so after the
   * button started typesetting a real PDF and saving it itself, so the agent
   * told people to "choose Save as PDF" in a dialog that never opened. It now
   * names the file it made, and says there is no link: it is on their device.
   */
  it('makes a real PDF and names it, rather than describing a print dialog', async () => {
    await call('voidspace:board-write-script', { text: 'Title: The Room\n\nINT. ROOM — DAY\n\nShe waits.\n' });
    const r = await call('voidspace:board-screenplay', { action: 'pdf' });
    expect(r.ok).toBe(true);
    expect(r.fileName).toMatch(/\.pdf$/);
    expect(r.pages).toBeGreaterThanOrEqual(1);
    expect(r.note).toContain(r.fileName);
    expect(r.note).toContain('downloads');
    expect(r.note).not.toContain('print dialog');
  });

  it('says nothing was made for an empty screenplay, instead of claiming a file', async () => {
    await call('voidspace:board-write-script', { text: '' });
    const r = await call('voidspace:board-screenplay', { action: 'pdf' });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Nothing was saved');
  });

  it('offers the .fountain source as the portable export', async () => {
    await call('voidspace:board-write-script', { text: 'INT. ROOM — DAY\n\nShe waits.\n' });
    const r = await call('voidspace:board-screenplay', { action: 'fountain' });
    expect(r.ok).toBe(true);
    expect(r.note).toContain('Final Draft');
  });
});

/**
 * ARGUMENTS AS THE MODEL ACTUALLY SENDS THEM.
 *
 * Smaller models routinely emit a nested array as a JSON string. Observed live:
 * two of four `board_draw` attempts in one turn arrived as
 * `"elements": "[{\"kind\":\"text\",…}]"`, were refused as empty, and the agent
 * retried the identical call — a full LLM round trip each, while the user
 * watched a spinner.
 */
describe('tolerant list arguments', () => {
  it('accepts elements sent as a JSON string', async () => {
    const r = await call('voidspace:board-draw', {
      elements: JSON.stringify([{ kind: 'note', text: 'stringified', x: 0, y: 0 }]),
    });
    expect(r.ok).toBe(true);
    expect(r.created).toBe(1);
  });

  it('accepts edit ops sent as a JSON string', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'shape', text: 'x', x: 0, y: 0, w: 100, h: 100 }],
    });
    const r = await call('voidspace:board-edit-canvas', {
      ops: JSON.stringify([{ id: drawn.ids[0], op: 'move', x: 40, y: 60 }]),
    });
    expect(r.changed).toBe(1);
  });

  it('still refuses a genuinely empty list, and says so', async () => {
    const r = await call('voidspace:board-draw', { elements: '[]' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('empty');
  });

  it('does not mistake a non-array string for a list', async () => {
    const r = await call('voidspace:board-draw', { elements: 'a note please' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('empty');
  });
});

/**
 * ADDITIVE WRITES ARE NOT GUARDED BY THE REVISION.
 *
 * `rev` counts every `blockUpdated`, not the user's edits — a freshly opened
 * empty board already reported `rev: 444`. Guarding an ADDITIVE draw with it
 * produced `board_changed` on a board nobody had touched, twice in one turn,
 * and the agent dutifully re-read and retried each time.
 */
describe('the revision guard applies where it means something', () => {
  it('allows a text edit after unrelated board changes when the read text is unchanged', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'Original words', x: 0, y: 0 }],
    });
    const read = await call('voidspace:board-canvas-read', { ids: drawn.ids });
    await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'Other', x: 600, y: 0 }] });
    const result = await call('voidspace:board-edit-canvas', {
      expectRev: read.rev, ops: [{ id: drawn.ids[0], op: 'text', text: 'Revised words' }],
    });
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(1);
  });

  it('refuses to overwrite text changed after the agent read it', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'Original words', x: 0, y: 0 }],
    });
    const read = await call('voidspace:board-canvas-read', { ids: drawn.ids });
    await call('voidspace:board-edit-canvas', {
      ops: [{ id: drawn.ids[0], op: 'text', text: 'User correction' }],
    });
    const result = await call('voidspace:board-edit-canvas', {
      expectRev: read.rev, ops: [{ id: drawn.ids[0], op: 'text', text: 'Stale agent replacement' }],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('board_changed');
  });

  it('preserves a user formatting change even when the words stay the same', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'Original words', x: 0, y: 0 }],
    });
    const read = await call('voidspace:board-canvas-read', { ids: drawn.ids });
    const note = board.store.getBlock(drawn.ids[0])!.model;
    const paragraph = board.store.getBlock(note.children[0]!.id)!.model;
    board.store.updateBlock(paragraph, { type: 'h2' });
    const result = await call('voidspace:board-edit-canvas', {
      expectRev: read.rev, ops: [{ id: drawn.ids[0], op: 'text', text: 'Agent replacement' }],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('board_changed');
  });

  it('draws even when the rev has moved on — nothing can be lost by adding', async () => {
    const before = (await call('voidspace:board-read')).rev;
    await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'a', x: 0, y: 0 }] });

    const r = await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'b', x: 600, y: 0 }],
      expectRev: before,          // deliberately stale
    });
    expect(r.ok).toBe(true);
  });

  it('still refuses a stale EDIT, which really can overwrite the user', async () => {
    const drawn = await call('voidspace:board-draw', {
      elements: [{ kind: 'shape', text: 'x', x: 0, y: 0, w: 100, h: 100 }],
    });
    const stale = (await call('voidspace:board-read')).rev - 1;
    const r = await call('voidspace:board-edit-canvas', {
      ops: [{ id: drawn.ids[0], op: 'delete' }],
      expectRev: stale,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('board_changed');
  });

  /** And a stale SHOT write is still refused — the case the guard was built for. */
  it('still refuses a stale shot update', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const r = await call('voidspace:board-update-shot', {
      shotId: shots.shots[0].id, title: 'B', expectRev: shots.rev - 1,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('board_changed');
  });
});

/**
 * A take's LIFE, from the placeholder the page writes when a render starts to
 * the row it fills in when the clip lands.
 *
 * The start of that life was broken and silently so: `board-add-take` demanded
 * a url unconditionally, so the running placeholder was refused, `generateShot`
 * got no takeId back, and the completion update — which is gated on that id —
 * never ran. The board generated a clip, paid for it, and showed nothing.
 * Nothing above or below this boundary can see that; only these can.
 */
describe('board_add_take', () => {
  it('accepts a RUNNING take with no url — that is what running means', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-add-take', {
      shotId: shots.shots[0].id,
      status: 'running',
      url: '',
      src: '',
      kind: 'video',
      label: 'Take 1',
    });
    expect(res.ok).not.toBe(false);
    expect(res.takeId).toBeTruthy();
  });

  it('accepts a FAILED take with no url, so the failure is visible on the card', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-add-take', {
      shotId: shots.shots[0].id, status: 'failed', url: '', error: 'no credits',
    });
    expect(res.takeId).toBeTruthy();
  });

  it('still refuses a READY take with nothing to play', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const res = await call('voidspace:board-add-take', {
      shotId: shots.shots[0].id, status: 'ready', url: '',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('bad_request');
  });

  /** The whole round trip, which is the thing that was actually broken. */
  it('carries a placeholder through to a finished take', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    const started = await call('voidspace:board-add-take', {
      shotId, status: 'running', url: '', kind: 'video', label: 'Take 1',
    });
    const done = await call('voidspace:board-update-take', {
      shotId, takeId: started.takeId,
      status: 'ready', url: 'https://x/clip.mp4', src: 'https://x/clip.mp4', durationSec: 5,
    });
    expect(done.ok).not.toBe(false);
    const read = await call('voidspace:board-read');
    const shot = read.shots.find((s: any) => s.id === shotId);
    // A running take cannot be the chosen one; becoming ready is what makes it
    // the shot, and that is the rule this round trip has to preserve.
    expect(shot.chosenTakeId).toBe(started.takeId);
  });

  it('puts a newly finished take up over the one being watched', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    const one = await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://x/1.mp4', kind: 'video',
    });
    const two = await call('voidspace:board-add-take', { shotId, status: 'running', url: '', kind: 'video' });
    const chosen = async () => (await call('voidspace:board-read')).shots.find((s: any) => s.id === shotId).chosenTakeId;
    expect(await chosen()).toBe(one.takeId);
    await call('voidspace:board-update-take', { shotId, takeId: two.takeId, status: 'ready', url: 'https://x/2.mp4' });
    expect(await chosen()).toBe(two.takeId);
    // Re-saving a take that was already ready (a poster arriving later) does not
    // take the picture back from the one the person picked.
    await call('voidspace:board-choose-take', { shotId, takeId: one.takeId });
    await call('voidspace:board-update-take', { shotId, takeId: two.takeId, status: 'ready', poster: 'https://x/2.jpg' });
    expect(await chosen()).toBe(one.takeId);
  });
});

describe('board_take_progress', () => {
  it('needs a takeId', async () => {
    const res = await call('voidspace:board-take-progress', { label: 'x' });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('empty');
  });

  /** It must NOT write the document — that is its entire reason for existing.
   *  A rev bump would mean an undo step and a save per poll. */
  it('does not change the board', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const started = await call('voidspace:board-add-take', {
      shotId: shots.shots[0].id, status: 'running', url: '',
    });
    const before = (await call('voidspace:board-read')).rev;
    await call('voidspace:board-take-progress', {
      shotId: shots.shots[0].id, takeId: started.takeId, label: 'sampling 4/8', cancellable: true,
    });
    expect((await call('voidspace:board-read')).rev).toBe(before);
  });
});

/**
 * Recovering renders that outlived the tab that started them.
 *
 * `running` was persisted from the start "so a reload can resume polling", and
 * nothing ever did — the take's `jobId` was being filled with the board's own
 * progress-toast id, which no machine has heard of. So the spinner ran forever
 * on a shot whose clip was already sitting in the Library.
 */
describe('board_running_takes', () => {
  it('reports nothing when nothing is running', async () => {
    await call('voidspace:board-add-shots', { titles: ['A'] });
    const r = await call('voidspace:board-running-takes');
    expect(r.ok).toBe(true);
    expect(r.takes).toEqual([]);
  });

  it('carries the handle and the machine, so a resume can address it', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    const started = await call('voidspace:board-add-take', {
      shotId, status: 'running', url: '', kind: 'video',
    });
    await call('voidspace:board-update-take', {
      shotId, takeId: started.takeId,
      jobId: 'bb2ce43b', runtime: 'local', nodeVia: 'loopback', nodeName: 'WORKHORSE-GPU',
    });

    const r = await call('voidspace:board-running-takes');
    expect(r.takes).toHaveLength(1);
    expect(r.takes[0]).toMatchObject({
      shotId, takeId: started.takeId,
      jobId: 'bb2ce43b', runtime: 'local', nodeVia: 'loopback', nodeName: 'WORKHORSE-GPU',
    });
  });

  /** A job id means nothing without the machine that owns it, so a junk `via`
   *  must not be stored — it would address a resume at the wrong computer. */
  it('refuses a nodeVia that is not a real route', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    const started = await call('voidspace:board-add-take', {
      shotId, status: 'running', url: '',
    });
    await call('voidspace:board-update-take', {
      shotId, takeId: started.takeId, jobId: 'x1', nodeVia: 'carrier-pigeon', runtime: 'banana',
    });
    const r = await call('voidspace:board-running-takes');
    expect(r.takes[0].nodeVia).toBe('');
    expect(r.takes[0].runtime).toBe('');
  });

  it('drops a take from the list once it finishes', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    const started = await call('voidspace:board-add-take', {
      shotId, status: 'running', url: '', kind: 'video',
    });
    expect((await call('voidspace:board-running-takes')).takes).toHaveLength(1);
    await call('voidspace:board-update-take', {
      shotId, takeId: started.takeId, status: 'ready', url: 'https://x/c.mp4',
    });
    expect((await call('voidspace:board-running-takes')).takes).toEqual([]);
  });

  /** A CLOUD take has no handle and no cancel. It must still be reported, so the
   *  page can say so rather than leaving it spinning in silence. */
  it('reports a cloud take with no handle rather than hiding it', async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = shots.shots[0].id;
    await call('voidspace:board-add-take', {
      shotId, status: 'running', url: '', runtime: 'cloud',
    });
    const r = await call('voidspace:board-running-takes');
    expect(r.takes).toHaveLength(1);
    expect(r.takes[0].jobId).toBe('');
    expect(r.takes[0].runtime).toBe('cloud');
  });
});

describe('board_shot_gen_input · whether the clip speaks', () => {
  /**
   * WHAT THIS REPLACED. The card carried a Speaks / Silent toggle writing
   * `voiceMode`, and this payload read it. That asked the user to decide
   * something the writing had already decided twice — SHOT describes the video
   * including any dialogue in it, NARRATION is a separate track over the top —
   * and it defaulted to SILENT, so a shot whose prompt contained a line
   * generated a silent clip with nothing on the card to explain it.
   *
   * `dialogue` permits speech, it does not command it: a model with native
   * dialogue speaks the lines it finds and stays quiet when there are none. So
   * the prompt decides, which is what everyone believed was happening.
   */
  it('lets a model that can speak do so, without being asked', async () => {
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', {
      shotId, action: 'She turns and says "welcome my viewers".',
    });

    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.voiceMode).toBe('dialogue');
  });

  it('never asks a model that cannot speak for dialogue', async () => {
    // Asking one that cannot either errors deep in a provider or is accepted
    // and ignored — and the user is charged for a clip that was never going to
    // speak.
    setModelCatalogue([{ ...SEEDANCE, nativeDialogue: false }], SEEDANCE.id);
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    // A shot with nothing written in it is refused before any of this.
    await call('voidspace:board-update-shot', { shotId, action: 'She turns.' });
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.voiceMode).toBe('silent');
  });

  it('keeps a narration separate on every model, because that is what it means', async () => {
    /**
     * This read `voiceover && !wantsDialogue`, which said the OPPOSITE on a
     * model that speaks: a narrator's line was handed to the video model to
     * perform on camera. A narrator is not a character in the scene, and this
     * flag is what decides which one the line becomes.
     */
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', {
      shotId, action: 'She turns to the window.', voiceover: 'It had rained all week.',
    });

    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.voiceMode).toBe('dialogue');       // the model may still speak on camera
    expect(out.narrationIsSeparate).toBe(true);   // but the narrator is laid over
  });

  it('says a shot with no narration has none to lay over', async () => {
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', { shotId, action: 'She turns.' });
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.narrationIsSeparate).toBe(false);
  });
});

/**
 * GRAPHIC LAYERS over a shot.
 *
 * The agent surface for the thing a shot could never do before: keep its picture
 * AND have something drawn on top of it. Each test names the failure it stops.
 */
describe('board graphic layers', () => {
  const newShot = async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    return shots.shots[0].id as string;
  };

  it('adds a layer to a CLIP shot, leaving what fills the frame alone', async () => {
    // THE point of the feature. Before this, "her name while she talks" meant
    // turning the shot into a graphic and losing the footage.
    const shotId = await newShot();

    const res = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });

    expect(res.ok).not.toBe(false);
    expect(res.graphicId).toBeTruthy();
    const shot = res.shots.find((x: any) => x.id === shotId);
    expect(shot.kind).toBe('clip');
    expect(shot.graphics.map((g: any) => g.block)).toEqual(['stat-card']);
  });

  it('refuses a block that is not installed, and says how to find one', async () => {
    // A name the agent half-remembers renders as nothing at all, three minutes
    // and one compile later. Costing it a turn is much cheaper.
    const shotId = await newShot();

    const res = await call('voidspace:board-add-graphic', { shotId, block: 'stat-crad' });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe('unknown_block');
    expect(res.message).toContain('board_block_catalog');
  });

  it('names the near matches when the search can find any', async () => {
    // The refusal is only as useful as what it offers instead. A partial name
    // is the common case -- the agent remembers the idea, not the spelling.
    const shotId = await newShot();

    const res = await call('voidspace:board-add-graphic', { shotId, block: 'stat' });

    expect(res.ok).toBe(false);
    expect(res.message).toContain('stat-card');
  });

  it('allows a layer with NO block yet, because the card shows a picker', async () => {
    const shotId = await newShot();
    const res = await call('voidspace:board-add-graphic', { shotId });
    expect(res.graphicId).toBeTruthy();
  });

  it('MERGES slots rather than replacing them', async () => {
    // A layer is filled from two directions -- typed here, dropped on the card.
    // A wholesale write is guaranteed to destroy one of them.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'browser-mockup' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { screenshot: 'https://x.test/a.png' },
    });

    const res = await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { headline: 'Ship it' },
    });

    const g = res.shots.find((x: any) => x.id === shotId).graphics[0];
    // The digest reports a media slot as "set" rather than its url, on purpose.
    expect(g.slots).toEqual({ screenshot: 'set', headline: 'Ship it' });
  });

  it('an empty string CLEARS one slot', async () => {
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { stat: '92%', caption: 'of users' },
    });

    const res = await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { caption: '' },
    });

    const g = res.shots.find((x: any) => x.id === shotId).graphics[0];
    expect(g.slots).toEqual({ stat: '92%' });
  });

  it('drops a key the block never declared, and names it back', async () => {
    // The filler passes every key through whether the block asked for it or not,
    // so a typo renders the placeholder and looks exactly like the value never
    // arriving.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });

    const res = await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { stat: '92%', headine: 'oops' },
    });

    expect(res.ignoredKeys).toEqual(['headine']);
    expect(res.accepted).toEqual(['stat']);
    expect(res.note).toContain('stat');
  });

  it('does NOT report a media url in the digest', async () => {
    // Same rule the reference list follows: a board with a dozen pictures in
    // graphics would otherwise put a dozen signed urls into every read.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'browser-mockup' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { screenshot: 'https://x.test/secret.png' },
    });

    const res = await call('voidspace:board-read');

    const g = res.shots.find((x: any) => x.id === shotId).graphics[0];
    expect(g.slots.screenshot).toBe('set');
    expect(JSON.stringify(res)).not.toContain('secret.png');
  });

  it('reports the REAL url to the render channel, which is not a tool', async () => {
    // Rendering needs the actual file. It asks on a channel no model is offered,
    // which is what lets the digest stay redacted.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'browser-mockup' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { screenshot: 'https://x.test/real.png' },
    });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending).toHaveLength(1);
    expect(res.pending[0].slots.screenshot).toBe('https://x.test/real.png');
    expect(res.pending[0].block).toBe('browser-mockup');
  });

  it('a layer that already has its file is NOT offered for rendering again', async () => {
    // What makes recompiling cheap. Offering it would tempt the caller into
    // paying for a render of something that has not changed.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, renderedUrl: 'https://x.test/a.webm', renderHash: 'h1',
    });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending).toEqual([]);
  });

  it('a layer with no block is never offered for rendering', async () => {
    const shotId = await newShot();
    await call('voidspace:board-add-graphic', { shotId });
    const res = await call('voidspace:board-graphic-fills');
    expect(res.pending).toEqual([]);
  });

  it('changing the words INVALIDATES the render, so compile cannot ship stale copy', async () => {
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, renderedUrl: 'https://x.test/a.webm', renderHash: 'h1',
    });

    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { stat: '48%' },
    });

    const res = await call('voidspace:board-graphic-fills');
    expect(res.pending).toHaveLength(1);
  });

  it('removes a layer', async () => {
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });

    const res = await call('voidspace:board-remove-graphic', {
      shotId, graphicId: add.graphicId,
    });

    expect(res.shots.find((x: any) => x.id === shotId).graphics).toEqual([]);
  });

  it('refuses a graphic id that is not on that shot', async () => {
    const shotId = await newShot();
    const res = await call('voidspace:board-remove-graphic', { shotId, graphicId: 'nope' });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('not_found');
  });

  it('carries the timing rules through, including the end anchor', async () => {
    // An end-anchored layer follows a longer take instead of stranding itself
    // where the shorter one used to finish.
    const shotId = await newShot();
    const add = await call('voidspace:board-add-graphic', {
      shotId, block: 'stat-card', offsetSec: 1.5, durationSec: 2, anchor: 'end',
    });

    const g = add.shots.find((x: any) => x.id === shotId).graphics[0];
    expect(g.offsetSec).toBe(1.5);
    expect(g.durationSec).toBe(2);
    expect(g.anchor).toBe('end');
  });
});

describe('board graphic layers: over or baked', () => {
  const newShot = async () => {
    const shots = await call('voidspace:board-add-shots', { titles: ['A'] });
    return shots.shots[0].id as string;
  };

  it('reports the mode on every layer, so the agent can advise on the cost', async () => {
    const shotId = await newShot();
    await call('voidspace:board-add-graphic', { shotId, block: 'stat-card' });

    const res = await call('voidspace:board-read');

    expect(res.shots.find((x: any) => x.id === shotId).graphics[0].mode).toBe('overlay');
  });

  it('BLOCKS a bake on a shot with no picture, and says how to fix it', async () => {
    // Skipping it would make the layer vanish from the render queue and then
    // from the compile, with nothing anywhere saying why. The user would see an
    // empty graphic track and conclude the feature is broken.
    const shotId = await newShot();
    await call('voidspace:board-add-graphic', { shotId, block: 'stat-card', mode: 'bake' });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending).toHaveLength(1);
    expect(res.pending[0].blocked).toContain('generate this shot first');
    expect(res.pending[0].backdropUrl).toBeUndefined();
  });

  it('puts the footage in the BLOCK’S VIDEO SLOT when it declares one', async () => {
    // The block was laid out around that slot, and it is the whole reason to
    // bake rather than overlay. A backdrop behind the composition would be
    // hidden entirely for the 13 starters that paint an opaque #root.
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://example.test/master.mp4', kind: 'video', durationSec: 5,
    });
    await call('voidspace:board-add-graphic', { shotId, block: 'video-hero', mode: 'bake' });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].slots.clip).toBe('https://example.test/master.mp4');
    // No backdrop: the block has somewhere better to put it.
    expect(res.pending[0].backdropUrl).toBeUndefined();
  });

  it('never overwrites a video slot the user filled themselves', async () => {
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://example.test/master.mp4', kind: 'video', durationSec: 5,
    });
    const add = await call('voidspace:board-add-graphic', {
      shotId, block: 'video-hero', mode: 'bake',
    });
    await call('voidspace:board-update-graphic', {
      shotId, graphicId: add.graphicId, slots: { clip: 'https://example.test/theirs.mp4' },
    });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].slots.clip).toBe('https://example.test/theirs.mp4');
  });

  it('hands a bake the PLAYING take as its backdrop, at full quality', async () => {
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId,
      status: 'ready',
      url: 'https://example.test/master.mp4',
      src: 'https://example.test/poster.jpg',
      kind: 'video',
      durationSec: 7,
    });
    await call('voidspace:board-add-graphic', { shotId, block: 'stat-card', mode: 'bake' });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].blocked).toBeUndefined();
    // The master, never the poster: baking from `src` would blow a still up to
    // fill the frame.
    expect(res.pending[0].backdropUrl).toBe('https://example.test/master.mp4');
    // A bake IS the shot's picture, so it runs as long as the footage does.
    expect(res.pending[0].durationSec).toBe(7);
  });

  it('an overlay with its OWN length keeps it, however long the take is', async () => {
    // The whole economic argument for overlays. A 3s lower third over a
    // ten-minute take is three seconds of rendering.
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://example.test/long.mp4', kind: 'video', durationSec: 600,
    });
    await call('voidspace:board-add-graphic', { shotId, block: 'stat-card', durationSec: 3 });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].durationSec).toBe(3);
    expect(res.pending[0].backdropUrl).toBeUndefined();
  });

  it('an OVERLAY with no length is rendered UNFORCED, so the block runs as designed', async () => {
    // FOUND BY RUNNING THE FLOW AND MEASURING THE FILE. `lt-clean-bar` animates
    // in, holds and animates OUT over 4.8s (144 frames). Forcing it to cover a
    // 10.04s shot rendered 302 frames, took twice as long, and appended FIVE
    // SECONDS OF NOTHING after the bar had left. 0 means "do not force"; the
    // timeline then places it for the file's own length.
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://example.test/a.mp4', kind: 'video', durationSec: 10.04,
    });
    await call('voidspace:board-add-graphic', { shotId, block: 'stat-card', durationSec: 0 });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].durationSec).toBe(0);
  });

  it('a BAKE is always forced to the shot, because it IS the picture', async () => {
    // The opposite rule, and it has to be: a bake that ended early would cut the
    // shot short rather than merely stopping.
    const shotId = await newShot();
    await call('voidspace:board-add-take', {
      shotId, status: 'ready', url: 'https://example.test/a.mp4', kind: 'video', durationSec: 10.04,
    });
    await call('voidspace:board-add-graphic', {
      shotId, block: 'stat-card', mode: 'bake', durationSec: 0,
    });

    const res = await call('voidspace:board-graphic-fills');

    expect(res.pending[0].durationSec).toBe(10.04);
  });
});

/**
 * The board's SECOND exit. Until this shipped, `compile_to_video` was the only
 * way anything left a board — so planning, research and analysis all ended as
 * pixels the user retyped somewhere else.
 */
describe('board_document', () => {
  it('refuses honestly, and without opening anything, when there is nothing to export', async () => {
    const res = await call('voidspace:board-document', { action: 'markdown' });

    expect(res.ok).toBe(true);
    expect(res.empty).toBe(true);
    expect(res.markdown).toBeUndefined();
    // The sentence has to say what WOULD become a document, or the user is left
    // guessing why an apparently full board produced nothing.
    expect(res.note).toContain('frame');
  });

  it('returns the canvas as markdown, titled, with the frame as a heading', async () => {
    drawOnCanvas(board.std, [
      { kind: 'frame', title: 'Risks', x: 0, y: 0, w: 900, h: 700 },
      { kind: 'note', text: '- runway\n- hiring', x: 60, y: 80 },
    ]);

    const res = await call('voidspace:board-document', {
      action: 'markdown', title: 'Q3 planning',
    });

    expect(res.ok).toBe(true);
    expect(res.markdown).toContain('# Q3 planning');
    expect(res.markdown).toContain('## Risks');
    expect(res.markdown).toContain('- runway');
    expect(res.sections).toBe(1);
    expect(res.words).toBeGreaterThan(0);
  });

  /**
   * The order comes from where things sit on an infinite canvas, so "why are my
   * sections in this order" is the question this feature will be asked most.
   * Every action answers it up front rather than waiting to be asked.
   */
  it('always says where the order came from', async () => {
    drawOnCanvas(board.std, [{ kind: 'note', text: 'a thought', x: 0, y: 0 }]);

    const res = await call('voidspace:board-document', { action: 'markdown' });
    expect(res.note).toContain('no frames');

    drawOnCanvas(board.std, [
      { kind: 'frame', title: 'Options', x: 0, y: 900, w: 900, h: 700 },
      { kind: 'note', text: 'one', x: 60, y: 980 },
    ]);
    const framed = await call('voidspace:board-document', { action: 'markdown' });
    expect(framed.note).toContain('top to bottom');
  });

  /**
   * A silent omission reads as a broken export: the user sees their storyboard
   * missing and assumes the whole thing is unreliable.
   */
  it('names the storyboard it left out', async () => {
    await call('voidspace:board-add-shots', { titles: ['Cold open'] });
    drawOnCanvas(board.std, [{ kind: 'note', text: 'a thought', x: 0, y: 3000 }]);

    const res = await call('voidspace:board-document', { action: 'markdown' });
    expect(res.note).toContain('storyboard shot');
    expect(res.markdown).not.toContain('Cold open');
  });

  it('opens and closes the page without touching the document', async () => {
    drawOnCanvas(board.std, [{ kind: 'note', text: 'a thought', x: 0, y: 0 }]);

    const opened = await call('voidspace:board-document', { action: 'open' });
    expect(opened.open).toBe(true);
    expect(documentView!.isOpen()).toBe(true);

    const closed = await call('voidspace:board-document', { action: 'close' });
    expect(closed.open).toBe(false);
    expect(documentView!.isOpen()).toBe(false);
  });
});

/**
 * ── ONE AGENT ACTION IS ONE Ctrl+Z ──────────────────────────────────────────
 *
 * BlockSuite merges consecutive writes into one undo unit until something calls
 * `captureSync()`. Right for a person typing; wrong the moment a second author
 * appears. With no boundary, what the agent does next merges into what the USER
 * did last, so one Ctrl+Z takes back both — their edit AND the agent's work —
 * and there is no way to undo only the agent.
 *
 * Several paths already closed the unit themselves, which was exactly the
 * problem: whether an agent action was separately undoable depended on which
 * verb it happened to be.
 */
describe('agent actions undo as their own step', () => {
  it('does not swallow the user\'s previous edit', async () => {
    // The user draws something and it settles into their own undo unit.
    const mine = drawOnCanvas(board.std, [
      { kind: 'note', text: 'the user wrote this', x: 0, y: 0, w: 400, h: 100 },
    ]);
    board.std.store.captureSync();

    // Then the agent composes a page.
    const r = await call('voidspace:board-compose', {
      title: 'AGENT PAGE',
      sections: [{ title: 'S', cards: [{ text: 'agent card one' }, { text: 'agent card two' }] }],
    });
    expect(r.ok).toBe(true);

    board.store.undo();

    // The agent's work is gone and the user's note is still there.
    const left = readCanvas(board.std);
    expect(left.some(i => i.id === mine.ids[0])).toBe(true);
    expect(left.some(i => i.text?.includes('agent card one'))).toBe(false);
  });

  it('separates two agent actions, so the last one can be taken back alone', async () => {
    await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'first action', x: 0, y: 0, w: 400, h: 100 }],
    });
    await call('voidspace:board-draw', {
      elements: [{ kind: 'note', text: 'second action', x: 600, y: 0, w: 400, h: 100 }],
    });

    board.store.undo();

    const left = readCanvas(board.std).map(i => i.text ?? '');
    expect(left.some(t => t.includes('first action'))).toBe(true);
    expect(left.some(t => t.includes('second action'))).toBe(false);
  });

  /**
   * A checkpoint is harmless to the document and NOT free to the user:
   * `board_read` runs on effectively every turn, and splitting somebody's
   * in-progress typing because an agent glanced at the board is a worse bug
   * than the one being fixed.
   */
  it('does not checkpoint on a read', () => {
    expect(READ_ONLY_RPC.has('voidspace:board-read')).toBe(true);
    expect(READ_ONLY_RPC.has('voidspace:board-canvas-read')).toBe(true);
    expect(READ_ONLY_RPC.has('voidspace:board-screenshot')).toBe(true);
    // …and every verb that changes the document is NOT in it.
    for (const t of ['voidspace:board-draw', 'voidspace:board-compose',
      'voidspace:board-add-shots', 'voidspace:board-write-script',
      'voidspace:board-edit-canvas', 'voidspace:board-delete-shot']) {
      expect(READ_ONLY_RPC.has(t), `${t} must get an undo checkpoint`).toBe(false);
    }
  });
});

/**
 * `create_document` OVER THE WIRE.
 *
 * ── WHY THIS SUITE EXISTS ───────────────────────────────────────────────────
 * The handler had tests and they all passed while the feature was completely
 * dead in the browser. `onMessage` drops anything whose type does not start
 * with `voidspace:board-`, and this one was registered as
 * `voidspace:document-create` — so the message was discarded before dispatch,
 * no reply was ever sent, and the agent's tool call hung until the bridge timed
 * out. Nothing threw, nothing logged.
 *
 * `call()` posts a real message, so these tests cross that guard. The first one
 * would have failed.
 */
describe('create_document, over the wire', () => {
  /**
   * WARM THE LAZY MODULES FIRST.
   *
   * `call()` gives a handler 2s to reply, which is right for every other
   * message on this bus. The first document ever made also pays for importing
   * BlockSuite's markdown adapter and the two typesetters, and that alone can
   * exceed the budget — so without this the FIRST test in this block fails and
   * the rest pass, which reads as a flake rather than as module-load cost.
   *
   * The real bridge has the same problem and it is fixed there properly:
   * `DOCUMENT_RENDER_TIMEOUT_MS` in useBoardBridge, because a user on a cold
   * cache pays it too.
   */
  beforeAll(async () => {
    await import('@blocksuite/affine/shared/adapters');
    await import('@blocksuite/store');
    await import('../document');
    await import('../document/note-io');
  }, 60_000);

  it('EVERY handler is inside the board namespace the listener accepts', async () => {
    // A message outside the prefix is silently dropped, so a handler named
    // outside it can never run. Asserted against the real registry rather than
    // one name, because the next one added is the one nobody will check.
    const reply = await call('voidspace:board-document-create', {
      markdown: '# Hello\n\nBody.', title: 'Hello', format: 'md',
    });
    expect(reply.ok, 'the listener never dispatched — check the type prefix').toBe(true);
  });

  it('puts an editable document on the canvas and opens it', async () => {
    const reply = await call('voidspace:board-document-create', {
      markdown: '# Field Report\n\nA paragraph.\n\n- one\n- two\n',
      title: 'Field Report',
      format: 'md',
    });

    expect(reply.ok).toBe(true);
    expect(reply.noteId, 'nothing was placed on the board').toBeTruthy();
    expect(reply.fileName).toBe('Field Report.md');

    const model: any = board.store.getBlock(reply.noteId)!.model;
    expect(model.flavour).toBe('affine:note');
    expect(model.children.length).toBeGreaterThan(1);

    // Opened, because work the user cannot see reads as nothing having happened.
    expect(documentFocus!.isOpen()).toBe(true);
    expect(documentFocus!.current()).toBe(reply.noteId);
    expect(reply.note).toMatch(/OPEN ON THE BOARD/);
  });

  it('honours place:false for a caller that only wants the file', async () => {
    const reply = await call('voidspace:board-document-create', {
      markdown: '# Just A File\n\nBody.', title: 'Just A File', format: 'md', place: false,
    });
    expect(reply.ok).toBe(true);
    expect(reply.noteId).toBeUndefined();
    expect(documentFocus!.isOpen()).toBe(false);
  });

  it('refuses an empty document instead of placing a blank page', async () => {
    const reply = await call('voidspace:board-document-create', { markdown: '   ', title: 'X' });
    expect(reply.ok).toBe(false);
    expect(String(reply.message)).toMatch(/empty/i);
  });

  /**
   * The board has no code block — registering one costs a megabyte of Shiki. It
   * is still in the FILE, so the model has to be told which copy lost it rather
   * than the user discovering the gap.
   */
  it('reports what the canvas could not hold, rather than dropping it quietly', async () => {
    const reply = await call('voidspace:board-document-create', {
      markdown: '# With Code\n\nText.\n\n```\nconst x = 1;\n```\n',
      title: 'With Code',
      format: 'md',
    });
    expect(reply.ok).toBe(true);
    expect(String(reply.note)).toMatch(/code blocks/);
  });
});

/**
 * SHARING CAN FAIL WITHOUT THE DOCUMENT FAILING.
 *
 * The file is typeset on the device and downloaded BEFORE any upload is
 * attempted, so a signed-out board or a dead network costs the user a link,
 * not their document. Reporting that as a total failure would send the model
 * hunting for a problem the user cannot see — they have the file.
 *
 * This is the state these tests run in: `getParentToken` is mocked to null.
 */
describe('create_document when it cannot be shared', () => {
  it('still reports the document as made, and says where it is', async () => {
    const reply = await call('voidspace:board-document-create', {
      markdown: '# Offline Note\n\nBody.', title: 'Offline Note', format: 'md',
    });
    expect(reply.ok).toBe(true);
    expect(reply.fileName).toBe('Offline Note.md');
    expect(reply.url, 'there is no link without an upload').toBeUndefined();
    expect(String(reply.note)).toMatch(/downloaded it to the user/i);
    expect(String(reply.note)).toMatch(/could not be uploaded|Downloads/i);
  });

  /** The editable copy is local, so it must land regardless of the network. */
  it('still puts the editable document on the board', async () => {
    const reply = await call('voidspace:board-document-create', {
      markdown: '# Local Only\n\nBody.', title: 'Local Only', format: 'md',
    });
    expect(reply.noteId).toBeTruthy();
    expect(board.store.getBlock(reply.noteId)!.model.flavour).toBe('affine:note');
  });
});

/**
 * READING AND EDITING A DOCUMENT, OVER THE WIRE.
 *
 * Through `call()`, so these cross the listener's `voidspace:board-` prefix
 * guard — the guard that silently discarded `create_document` for a whole
 * release because its handler was named outside the namespace.
 */
describe('document read and edit, over the wire', () => {
  const DOC = [
    'Opening prose before any heading.', '',
    '# The Report', '', 'Intro.', '',
    '## Findings', '', 'What we found.', '',
    '### Detail', '', 'A subsection.', '',
    '## Recommendations', '', 'What to do.',
  ].join('\n');

  async function makeDoc(markdown = DOC, title = 'The Report') {
    const reply = await call('voidspace:board-document-create', {
      markdown, title, format: 'md', place: true,
    });
    expect(reply.ok).toBe(true);
    return reply.noteId as string;
  }

  it('lists every document on the board, because a board holds several', async () => {
    await makeDoc();
    await makeDoc('# Second\n\nIts body.', 'Second');

    const reply = await call('voidspace:board-document-read', {});
    expect(reply.ok).toBe(true);
    expect(reply.documents.map((d: any) => d.title).sort()).toEqual(['Second', 'The Report']);
    for (const doc of reply.documents) {
      expect(doc.noteId).toBeTruthy();
      expect(doc.words).toBeGreaterThan(0);
    }
  });

  it('returns the outline alone when that is all that was asked for', async () => {
    const noteId = await makeDoc();
    const reply = await call('voidspace:board-document-read', { noteId, outlineOnly: true });

    expect(reply.markdown, 'outlineOnly must not carry the body').toBeUndefined();
    expect(reply.outline.map((s: any) => s.heading))
      .toEqual(['', 'The Report', 'Findings', 'Detail', 'Recommendations']);
    expect(reply.note).toMatch(/stable/i);
  });

  it('reads just the sections asked for, by id', async () => {
    const noteId = await makeDoc();
    const { outline } = await call('voidspace:board-document-read', { noteId, outlineOnly: true });
    const recs = outline.find((s: any) => s.heading === 'Recommendations');

    const reply = await call('voidspace:board-document-read', { noteId, sectionIds: [recs.id] });
    expect(reply.markdown).toContain('What to do');
    expect(reply.markdown).not.toContain('What we found');
  });

  /** Truncation that is not reported is a summary of a document half seen. */
  it('says which sections did not fit, by id', async () => {
    const long = ['# Long'];
    for (let i = 1; i <= 30; i++) long.push('', `## S${i}`, '', 'Body. '.repeat(60));
    const noteId = await makeDoc(long.join('\n'), 'Long');

    const reply = await call('voidspace:board-document-read', { noteId, budget: 3000 });
    expect(reply.omitted.length).toBeGreaterThan(0);
    expect(reply.note).toMatch(/NOT SEEN ALL OF IT/);
    expect(reply.omitted[0].id).toBeTruthy();
  });

  it('replaces one section and leaves the rest of the document alone', async () => {
    const noteId = await makeDoc();
    const { outline } = await call('voidspace:board-document-read', { noteId, outlineOnly: true });
    const findings = outline.find((s: any) => s.heading === 'Findings');

    const edit = await call('voidspace:board-document-edit', {
      noteId, where: 'replace', sectionId: findings.id,
      markdown: '## Findings\n\nRewritten.',
    });
    expect(edit.ok).toBe(true);
    // The outline comes back FRESH, so held addresses cannot go stale silently.
    expect(edit.outline.map((s: any) => s.heading))
      .toEqual(['', 'The Report', 'Findings', 'Recommendations']);

    const after = await call('voidspace:board-document-read', { noteId });
    expect(after.markdown).toContain('Rewritten');
    expect(after.markdown).not.toContain('What we found');
    expect(after.markdown).toContain('What to do');
  });

  it('appends without needing a section id', async () => {
    const noteId = await makeDoc();
    const edit = await call('voidspace:board-document-edit', {
      noteId, where: 'append', markdown: '## Next Steps\n\nGo.',
    });
    expect(edit.outline.at(-1).heading).toBe('Next Steps');
  });

  it('refuses an unknown document rather than editing the wrong one', async () => {
    const reply = await call('voidspace:board-document-edit', {
      noteId: 'nope', where: 'append', markdown: '## X\n\nY.',
    });
    expect(reply.ok).toBe(false);
    expect(String(reply.message)).toMatch(/no document/i);
  });

  it('refuses a bad `where` by naming the ones that work', async () => {
    const noteId = await makeDoc();
    const reply = await call('voidspace:board-document-edit', {
      noteId, where: 'shuffle', sectionId: 'x', markdown: 'y',
    });
    expect(reply.ok).toBe(false);
    expect(String(reply.message)).toMatch(/replace, before, after, append or delete/);
  });

  it('requires a sectionId for everything but append', async () => {
    const noteId = await makeDoc();
    const reply = await call('voidspace:board-document-edit', {
      noteId, where: 'replace', markdown: '## X\n\nY.',
    });
    expect(reply.ok).toBe(false);
    expect(String(reply.message)).toMatch(/sectionId is required/);
  });
});

/**
 * GREP, over the wire.
 *
 * `searchDocument` had unit tests and the RPC path did not — the same gap that
 * let a whole tool sit behind the listener's prefix guard, unreachable and
 * green. This crosses the listener.
 */
describe('document search, over the wire', () => {
  async function doc() {
    const reply = await call('voidspace:board-document-create', {
      markdown: [
        '# Pricing Review', '',
        '## Current plans', '', 'Pricing starts at ten pounds a month.', '',
        '## Competitors', '', 'Their pricing is opaque.', '',
        '## Recommendation', '', 'Leave it alone for now.',
      ].join('\n'),
      title: 'Pricing Review', format: 'md', place: true,
    });
    return reply.noteId as string;
  }

  it('returns hits with the section id each one is in', async () => {
    const noteId = await doc();
    const reply = await call('voidspace:board-document-read', { noteId, search: 'pricing' });

    expect(reply.ok).toBe(true);
    expect(reply.hits.length).toBeGreaterThanOrEqual(2);
    for (const h of reply.hits) expect(h.id, 'a hit with no section id leads nowhere').toBeTruthy();
    expect(reply.hits.map((h: any) => h.heading)).toContain('Current plans');
    expect(reply.note).toMatch(/section id/i);
  });

  /** The id from a search must work directly as a read address. */
  it('a hit id reads back that section and nothing else', async () => {
    const noteId = await doc();
    const { hits } = await call('voidspace:board-document-read', { noteId, search: 'opaque' });
    const read = await call('voidspace:board-document-read', { noteId, sectionIds: [hits[0].id] });

    expect(read.markdown).toContain('opaque');
    expect(read.markdown).not.toContain('ten pounds');
  });

  /** And directly as an edit address, which is the whole point of carrying it. */
  it('a hit id edits that section', async () => {
    const noteId = await doc();
    const { hits } = await call('voidspace:board-document-read', { noteId, search: 'Leave it alone' });
    const edit = await call('voidspace:board-document-edit', {
      noteId, where: 'replace', sectionId: hits[0].id,
      markdown: '## Recommendation\n\nRaise it by ten percent.',
    });

    expect(edit.ok).toBe(true);
    const after = await call('voidspace:board-document-read', { noteId });
    expect(after.markdown).toContain('Raise it by ten percent');
    expect(after.markdown).not.toContain('Leave it alone');
  });

  it('says plainly when nothing matches, rather than returning the document', async () => {
    const noteId = await doc();
    const reply = await call('voidspace:board-document-read', { noteId, search: 'kangaroo' });
    expect(reply.hits).toEqual([]);
    expect(reply.markdown).toBeUndefined();
    expect(reply.note).toMatch(/Nothing matching/i);
  });
});

/**
 * AN AGENT EDIT IS ONLY DONE WHEN IT IS SAVED. Every mutating answer waits for
 * the cloud save and says `saved`; a false carries a warning. Reads are untouched.
 */
/**
 * A BOARD THAT MOVED TO ITS SHARED PROJECT (18 Dec 2026): its tab can no longer
 * save, and agents reported ok with only a "not saved yet" warning. Every call
 * is now an error with reason `board_moved`, and nothing changes on the board.
 */
describe('a board that moved to its shared project', () => {
  function reinstall(refusal: () => string | null, settle = vi.fn(async () => false)) {
    dispose?.();
    dispose = installBoardRpc({
      workspace: board.workspace,
      store: board.store,
      std: board.std,
      doc: board.doc,
      host: board.std.host as unknown as HTMLElement,
      surfaceId: board.surfaceId,
      pageId: board.pageId,
      destroy: () => {},
    }, { settleCloud: settle, refusal, document: () => documentView, documentFocus: () => documentFocus });
    return settle;
  }

  it('refuses an edit with an error, changes nothing and never waits for a save', async () => {
    const settle = reinstall(() => 'This board is shared now.');
    const before = Y.encodeStateVector(board.doc);
    const reply = await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'lost?', x: 0, y: 0 }] });
    expect(reply).toMatchObject({ ok: false, reason: 'board_moved', saved: false });
    expect(reply.error).toContain('shared');
    expect(Y.encodeStateVector(board.doc)).toEqual(before);
    expect(settle).not.toHaveBeenCalled();
  });

  it('refuses reads too: this copy may be older than the shared one', async () => {
    reinstall(() => 'This board is shared now.');
    for (const type of ['voidspace:board-read', 'voidspace:board-document-read', 'voidspace:board-document-edit']) {
      expect(await call(type, {})).toMatchObject({ ok: false, reason: 'board_moved' });
    }
  });

  it('answers normally while the board has not moved', async () => {
    reinstall(() => null, vi.fn(async () => true));
    const reply = await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'kept', x: 0, y: 0 }] });
    expect(reply.ok).toBe(true);
    expect(reply.saved).toBe(true);
  });
});

describe('save state on agent edits', () => {
  function reinstall(settle: (ms: number) => Promise<boolean>) {
    dispose?.();
    dispose = installBoardRpc({
      workspace: board.workspace,
      store: board.store,
      std: board.std,
      doc: board.doc,
      host: board.std.host as unknown as HTMLElement,
      surfaceId: board.surfaceId,
      pageId: board.pageId,
      destroy: () => {},
    }, { settleCloud: settle });
  }

  it('adds saved: true after a mutation the cloud accepted', async () => {
    const settle = vi.fn(async () => true);
    reinstall(settle);
    const reply = await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'hello', x: 0, y: 0 }] });
    expect(reply.ok).toBe(true);
    expect(reply.saved).toBe(true);
    expect(reply.warning).toBeUndefined();
    // Bounded under the page bridge's 8 s total, whatever the handler took.
    const budget = (settle.mock.calls[0] as unknown as [number])[0];
    expect(budget).toBeGreaterThanOrEqual(1_500);
    expect(budget).toBeLessThanOrEqual(6_000);
  });

  it('adds saved: false and a warning when the save did not land', async () => {
    reinstall(async () => false);
    const reply = await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'hello', x: 0, y: 0 }] });
    expect(reply.ok).toBe(true);
    expect(reply.saved).toBe(false);
    expect(reply.warning).toBe(UNSAVED_WARNING);
  });

  it('leaves reads alone and does not wait on a save for them', async () => {
    const settle = vi.fn(async () => true);
    reinstall(settle);
    const reply = await call('voidspace:board-read');
    expect(reply.saved).toBeUndefined();
    expect(settle).not.toHaveBeenCalled();
  });

  it('refuses a canvas edit with an unknown id, applying nothing', async () => {
    reinstall(async () => true);
    const drawn = await call('voidspace:board-draw', { elements: [{ kind: 'note', text: 'keep', x: 0, y: 0 }] });
    const id = drawn.ids[0];
    const reply = await call('voidspace:board-edit-canvas', {
      ops: [{ id, op: 'text', text: 'changed' }, { id: 'nope', op: 'delete' }],
    });
    expect(reply.ok).toBe(false);
    expect(reply.reason).toBe('unknown_ids');
    expect(reply.missing).toEqual(['nope']);
    expect(readCanvas(board.std).find(i => i.id === id)?.text).toBe('keep');
  });

  it('withSaveState passes refusals through untouched', async () => {
    const refusal = { ok: false, reason: 'x', message: 'y' };
    expect(await withSaveState(refusal, async () => true)).toBe(refusal);
    expect(await withSaveState({ ok: true }, async () => { throw new Error('boom'); }))
      .toMatchObject({ saved: false, warning: UNSAVED_WARNING });
  });
});

describe('board_shot_gen_input · the card prompt is the prompt', () => {
  /**
   * Founder's rule, 19 Dec 2026: "shot card prompt must go to models, thats
   * it." The payload used to append a reference legend ("@Image1 is psy,
   * character") and every media note, neither of which is on the card.
   */
  it('sends action then camera, with no legend and no notes appended', async () => {
    setModelCatalogue([{ ...SEEDANCE, maxRefAudios: 3 }], SEEDANCE.id);
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', {
      shotId, action: '@Image1 turns to the window.', camera: 'Slow push in.',
    });
    await call('voidspace:board-attach-media', {
      shotId, url: 'https://ex.test/psy.png', kind: 'image', name: 'psy.png',
      role: 'reference', tag: 'psy', refKind: 'character', note: 'keep the beard',
    });
    await call('voidspace:board-attach-media', {
      shotId, url: 'https://ex.test/voice.mp3', kind: 'audio', name: 'voice.mp3',
      role: 'reference', tag: 'psy-voice', note: 'calm', durationSec: 5,
    });

    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.error ?? out.message, JSON.stringify(out)).toBeUndefined();
    expect(out.prompt).toBe('@Image1 turns to the window. Slow push in.');
    expect(out.prompt).not.toContain('psy,');
    expect(out.prompt).not.toContain('keep the beard');
  });

  it('numbers the references the way the digest tags them, in the order they are sent', async () => {
    setModelCatalogue([{ ...SEEDANCE, id: 'muse/video-2-0', label: 'Meta Muse Video 2' }], 'muse/video-2-0');
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', { shotId, action: '@Image1 is the first frame. She walks in.' });
    // Stored reference first, first frame second: the model still gets the
    // first frame first, so it must be the one the card calls @Image1.
    await call('voidspace:board-attach-media', {
      shotId, url: 'https://ex.test/ref.png', kind: 'image', name: 'ref.png', role: 'reference',
    });
    const res = await call('voidspace:board-attach-media', {
      shotId, url: 'https://ex.test/first.png', kind: 'image', name: 'first.png', role: 'firstFrame',
    });
    const media = res.shots[0].media as Array<{ name: string; promptTag: string }>;
    expect(media.find(m => m.name === 'first.png')!.promptTag).toBe('@Image1');
    expect(media.find(m => m.name === 'ref.png')!.promptTag).toBe('@Image2');

    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.referenceUrls[0]).toContain('first.png');
    expect(out.referenceUrls[1]).toContain('ref.png');
    expect(out.prompt).toBe('@Image1 is the first frame. She walks in.');
  });
});

describe('board_shot_gen_input · a frame the model only gets as a reference must be named', () => {
  const MUSE: ModelCaps = { ...SEEDANCE, id: 'muse/video-2-0', label: 'Meta Muse Video 2', textOnly: true, maxRefAudios: 5 };
  const withFrame = async (action: string) => {
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', { shotId, action });
    await call('voidspace:board-attach-media', {
      shotId, url: 'https://ex.test/first.png', kind: 'image', name: 'first.png', role: 'firstFrame',
    });
    return shotId;
  };

  it('refuses a Muse first frame the prompt never names, and the card says the same', async () => {
    setModelCatalogue([MUSE], MUSE.id);
    const shotId = await withFrame('She walks in.');
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('frame_not_in_prompt');
    expect(out.message).toBe('This shot has a first frame (@Image1), but its prompt never says so, so Meta Muse Video 2 '
      + 'would treat it as an ordinary reference. Add "@Image1 is the first frame" to the prompt, or remove the frame.');
    const read = await call('voidspace:board-read', {});
    expect(read.shots[0].warnings).toContain(out.message);
  });

  it('sends it when the prompt names the frame', async () => {
    setModelCatalogue([MUSE], MUSE.id);
    const shotId = await withFrame('@Image1 is the first frame. She walks in.');
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.prompt).toBe('@Image1 is the first frame. She walks in.');
  });

  it('needs no mention where the frame goes in its own first-frame field (Seedance, frames only)', async () => {
    const shotId = await withFrame('She walks in.');
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.reason).toBeUndefined();
    expect(out.prompt).toBe('She walks in.');
  });

  it('warns on the card when a model that needs a picture has none', async () => {
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    await call('voidspace:board-update-shot', { shotId: created.shots[0].id, action: 'She walks in.' });
    const read = await call('voidspace:board-read', {});
    expect(read.shots[0].warnings.join(' ')).toContain('needs a picture to start from');
  });
});

describe('board_shot_gen_input · Seedance with a first frame and references', () => {
  it('sends the frame as @Image1 among the references, so the prompt must name it', async () => {
    const created = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = created.shots[0].id;
    await call('voidspace:board-update-shot', { shotId, action: 'She walks in.' });
    for (const [name, role] of [['first.png', 'firstFrame'], ['a.png', 'reference']]) {
      await call('voidspace:board-attach-media', { shotId, url: `https://ex.test/${name}`, kind: 'image', name, role });
    }
    const out = await call('voidspace:board-shot-gen-input', { shotId });
    expect(out.reason).toBe('frame_not_in_prompt');
    expect(out.message).toContain('Add "@Image1 is the first frame" to the prompt');
  });
});

/**
 * EVERY MODEL × EVERY CARD ITEM (founder, 19 Dec 2026: "some models take first
 * frame, some take first and last, some take references, so we must handle them
 * all correctly"). Each item is sent the way the card shows it, or the card
 * warns AND Generate refuses, before any charge. The server half of this table
 * (that 'ok' rows really reach the model, and refused rows really would not) is
 * Voidspace-Website main/composables/studio/board-shot-delivery.test.ts.
 */
describe('board_shot_gen_input · every model, every card item', () => {
  const base = { ...SEEDANCE, textOnly: false, inputModes: 'mixed' as const };
  const caps = (id: string, label: string, over: Partial<ModelCaps>): ModelCaps => ({ ...base, id, label, ...over });
  const GROK = { supportsLastFrame: false, usesReferenceTags: false, referenceTagSyntax: 'image' as const, maxRefImages: 7, maxRefVideos: 0, maxRefAudios: 0, nativeDialogue: false };
  const SEED = { supportsLastFrame: true, usesReferenceTags: true, maxRefImages: 9, maxRefVideos: 3, maxRefAudios: 3 };
  const TAKES_ALL = { supportsLastFrame: true, maxRefImages: 10, maxRefVideos: 5, maxRefAudios: 5, textOnly: true };
  const MODELS: ModelCaps[] = [
    caps('grok-imagine/image-to-video', 'xAI Grok Imagine', GROK),
    caps('grok-imagine-video-1-5-preview', 'xAI Grok Imagine 1.5 (preview)', GROK),
    caps('bytedance/seedance-2', 'ByteDance Seedance 2', SEED),
    caps('bytedance/seedance-2-5', 'ByteDance Seedance 2.5', { ...SEED, maxRefImages: 30 }),
    caps('bytedance/seedance-2-fast', 'ByteDance Seedance 2 Fast', SEED),
    caps('bytedance/seedance-2-mini', 'ByteDance Seedance 2 Mini', SEED),
    caps('minimax-h3/text-to-video', 'MiniMax H3 (Hailuo 03)', { supportsLastFrame: false, usesReferenceTags: false, maxRefImages: 9, maxRefVideos: 0, maxRefAudios: 0 }),
    caps('kling/v2-5-turbo-image-to-video-pro', 'Kling 2.5 Turbo Pro', { supportsLastFrame: false, usesReferenceTags: false, maxRefImages: 1, maxRefVideos: 0, maxRefAudios: 0, nativeDialogue: false, nativeAudio: false }),
    caps('sand-ai/magi-2', 'MAGI-2', { ...TAKES_ALL, usesReferenceTags: false, inputModes: 'framesOrRefs' }),
    caps('alibaba/happywan', 'HappyWan', { ...TAKES_ALL, usesReferenceTags: false, inputModes: 'framesOrRefs' }),
    caps('muse/video-2-0', 'Meta Muse Video 2', { ...TAKES_ALL, usesReferenceTags: true }),
    caps('local:node/wan', 'Wan (local)', { supportsLastFrame: true, usesReferenceTags: false, maxRefImages: 1, maxRefVideos: 0, maxRefAudios: 0, local: { nodeName: 'node', ready: true } as ModelCaps['local'] }),
  ];
  type Item = [kind: string, role: string];
  const F: Item = ['image', 'firstFrame']; const L: Item = ['image', 'lastFrame']; const R: Item = ['image', 'reference'];
  const V: Item = ['video', 'reference']; const A: Item = ['audio', 'reference']; const S: Item = ['audio', 'narration'];
  const CASES: Record<string, Item[]> = { F: [F], FL: [F, L], L: [L], R: [R], FR: [F, R], RV: [R, V], RA: [R, A], RS: [R, S], FS: [F, S] };
  const all = (r: string) => Object.fromEntries(Object.keys(CASES).map(k => [k, r]));
  const grok = { F: 'ok', FL: 'input_ignored', L: 'input_ignored', R: 'ok', FR: 'frame_or_references', RV: 'too_many_references', RA: 'too_many_references', RS: 'too_many_references', FS: 'frame_or_references' };
  const seed = all('ok');
  const framesOrRefs = { ...all('ok'), L: 'input_ignored' };
  const EXPECTED: Record<string, Record<string, string>> = {
    'grok-imagine/image-to-video': grok,
    'grok-imagine-video-1-5-preview': grok,
    'bytedance/seedance-2': seed, 'bytedance/seedance-2-5': seed, 'bytedance/seedance-2-fast': seed, 'bytedance/seedance-2-mini': seed,
    'minimax-h3/text-to-video': all('model_not_wired'),
    'kling/v2-5-turbo-image-to-video-pro': { ...all('input_ignored'), F: 'ok' },
    'sand-ai/magi-2': framesOrRefs, 'alibaba/happywan': framesOrRefs,
    'muse/video-2-0': all('ok'),
    'local:node/wan': { ...all('input_ignored'), F: 'ok' },
  };

  for (const model of MODELS) {
    it(`${model.label}: each item is sent as the card shows, or warned about and refused`, async () => {
      setModelCatalogue(MODELS, model.id);
      for (const [name, items] of Object.entries(CASES)) {
        const add = await call('voidspace:board-add-shots', { titles: [name] });
        const shotId = add.shots[0].id;
        await call('voidspace:board-set-shot-model', { shotId, model: model.id });
        // Frames are named in the prompt, so naming is never the reason here.
        const action = name === 'L' ? '@Image1 is the last frame.' : '@Image1 is the first frame. @Image2 is the last frame.';
        await call('voidspace:board-update-shot', { shotId, action });
        for (const [i, [kind, role]] of items.entries()) {
          await call('voidspace:board-attach-media', {
            shotId, url: `https://ex.test/${name}-${i}.${kind === 'image' ? 'png' : kind === 'video' ? 'mp4' : 'mp3'}`,
            kind, name: `${name}-${i}`, role, ...(kind !== 'image' ? { durationSec: 5 } : {}),
          });
        }
        const out = await call('voidspace:board-shot-gen-input', { shotId });
        const read = await call('voidspace:board-read', {});
        const warnings: string[] = read.shots.find((s: any) => s.id === shotId).warnings;
        const got = out.ok ? 'ok' : out.reason;
        expect(`${name}: ${got}`).toBe(`${name}: ${EXPECTED[model.id][name]}`);
        // The card and the request agree: warned iff refused.
        expect(`${name}: ${warnings.length > 0}`).toBe(`${name}: ${!out.ok}`);
        await call('voidspace:board-delete-shot', { shotId }).catch(() => {});
      }
    });
  }
});

describe('board_add_take · the length asked for', () => {
  it('keeps it beside the measured length, and the digest says when they differ', async () => {
    setModelCatalogue([SEEDANCE, { ...SEEDANCE, id: 'muse/video-2-0', label: 'Meta Muse Video 2' }], SEEDANCE.id);
    const add = await call('voidspace:board-add-shots', { titles: ['A'] });
    const shotId = add.shots[0].id;
    const t = await call('voidspace:board-add-take', { shotId, status: 'running', durationSec: 25, askedSec: 25, model: 'muse/video-2-0' });
    await call('voidspace:board-update-take', { shotId, takeId: t.takeId, status: 'ready', url: 'https://ex.test/t.mp4', durationSec: 23 });
    const read = await call('voidspace:board-read', {});
    const take = read.shots[0].takes[0];
    expect(take.lengthNote).toBe('Asked for 25 s, Meta Muse Video 2 made 23 s.');
  });
});
