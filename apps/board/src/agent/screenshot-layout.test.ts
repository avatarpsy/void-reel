/**
 * Module 2 of the Creator Course: `board_screenshot` on a board that is not
 * being laid out (a background window) threw "drawImage … width or height of
 * 0" for the whole capture, notes came out at their stored height, and after a
 * couple of failures the tab stopped answering. A whole-board picture of an
 * 18k-unit board hung the tab.
 *
 * These pin the pieces that can be wrong without a real canvas: when a board
 * counts as drawable, how big a picture may get, that blocks are woken without
 * an animation frame, and that one block that cannot be drawn costs that block
 * and not the picture.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_PICTURE_PIXELS, capScale, drawable, hasBox, layoutProblem, restoreRenderScale, usableBox, wakeSubjects,
  withRenderScale,
} from './screenshot-layout';
import { renderInPieces } from './screenshot';

describe('a board that is not laid out', () => {
  it('is refused with a sentence, before anything is touched', () => {
    const hidden = layoutProblem({ innerWidth: 0, innerHeight: 0, hostWidth: 0, hostHeight: 0 });
    expect(hidden).toMatch(/not laid out/);
    expect(hidden).toMatch(/board_canvas_read/);
    expect(layoutProblem({ innerWidth: 1600, innerHeight: 900, hostWidth: 0, hostHeight: 900 })).toMatch(/not laid out/);
  });

  it('is fine when it has a size, even in a background window', () => {
    expect(layoutProblem({ innerWidth: 1600, innerHeight: 900, hostWidth: 1200, hostHeight: 880 })).toBeNull();
  });

  it('never restores a viewport box with no size (that wrote NaN into the view)', () => {
    expect(usableBox({ x: 0, y: 0, w: 0, h: 0 })).toBe(false);
    expect(usableBox({ x: Number.NaN, y: 0, w: 100, h: 100 })).toBe(false);
    expect(usableBox(null)).toBe(false);
    expect(usableBox({ x: -200, y: 40, w: 1600, h: 900 })).toBe(true);
  });
});

describe('how big one picture may get', () => {
  it('fits the long edge on an ordinary board', () => {
    expect(capScale({ w: 3200, h: 1600 }, 1600)).toBeCloseTo(0.5);
    expect(capScale({ w: 400, h: 300 }, 1600)).toBe(2);
  });

  it('keeps the 18k board of Module 2 to a picture a tab can make', () => {
    const box = { w: 18_000, h: 9_000 };
    const scale = capScale(box, 1600)!;
    expect(scale).toBeGreaterThan(0);
    expect((box.w + 10) * scale * (box.h + 10) * scale).toBeLessThanOrEqual(MAX_PICTURE_PIXELS);
  });

  it('caps by pixels as well as by edge, and says no past the point of meaning', () => {
    const huge = capScale({ w: 80_000, h: 80_000 }, 1600)!;
    expect((80_010 * huge) ** 2).toBeLessThanOrEqual(MAX_PICTURE_PIXELS * 1.0001);
    expect(capScale({ w: 1_000_000, h: 1_000_000 }, 1600)).toBeNull();
  });
});

describe('waking the blocks being photographed', () => {
  it('runs the queued first renders and activates the subjects, with no animation frame', () => {
    const resolved: string[] = [];
    const vp = {
      _pendingChildrenUpdates: [
        { resolve: () => resolved.push('a') },
        { resolve: () => resolved.push('b') },
      ],
      setBlocksActive: vi.fn(),
    };
    const host = { querySelector: (sel: string) => (sel === 'gfx-viewport' ? vp : null) };
    wakeSubjects(host as never, ['n1', 'n2']);
    expect(resolved).toEqual(['a', 'b']);
    expect(vp._pendingChildrenUpdates).toEqual([]);
    expect(vp.setBlocksActive).toHaveBeenCalledWith(['n1', 'n2']);
  });

  it('does nothing on a board without a viewport element', () => {
    expect(() => wakeSubjects({ querySelector: () => null } as never, ['x'])).not.toThrow();
    expect(() => wakeSubjects(null, ['x'])).not.toThrow();
  });
});

describe('rendering at the scale of the picture', () => {
  it('reads the picture scale as the device ratio while it renders, then puts it back', async () => {
    const before = window.devicePixelRatio;
    const seen = await withRenderScale(0.25, async () => window.devicePixelRatio);
    expect(seen).toBe(0.25);
    expect(window.devicePixelRatio).toBe(before);
  });

  it('puts it back when the render throws', async () => {
    const before = window.devicePixelRatio;
    await expect(withRenderScale(0.5, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(window.devicePixelRatio).toBe(before);
  });
});

describe('a render that never finishes', () => {
  /**
   * Pre-deploy review: a render parked forever never reaches its `finally`, so
   * the page kept the picture's ratio for good; the abandoned-capture cleanup
   * did not put it back. `restoreRenderScale` does, and a late finish from the
   * abandoned render does not undo the next capture's override.
   */
  it('can be made to give the real device ratio back', async () => {
    const before = window.devicePixelRatio;
    let finishStuck: () => void = () => {};
    const stuck = withRenderScale(0.3, () => new Promise<void>(res => { finishStuck = res; }));
    await Promise.resolve();
    expect(window.devicePixelRatio).toBe(0.3);

    restoreRenderScale(); // what the cleanup does after ABANDON_MS
    expect(window.devicePixelRatio).toBe(before);

    // The next capture overrides again; the stuck one finishing must not undo it.
    let seen = 0;
    let finishNext: () => void = () => {};
    const next = withRenderScale(0.5, () => new Promise<void>(res => { seen = window.devicePixelRatio; finishNext = res; }));
    await Promise.resolve();
    finishStuck();
    await stuck;
    expect(seen).toBe(0.5);
    expect(window.devicePixelRatio).toBe(0.5);
    finishNext();
    await next;
    expect(window.devicePixelRatio).toBe(before);
  });
});

describe('one block that cannot be drawn', () => {
  const realGetContext = HTMLCanvasElement.prototype.getContext;
  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = realGetContext;
  });

  /** A 2D context that records what was drawn where. */
  function fakeCanvas() {
    const drawn: Array<{ w: number; h: number; x: number; y: number }> = [];
    HTMLCanvasElement.prototype.getContext = function () {
      return {
        fillStyle: '',
        fillRect: () => {},
        drawImage: (img: { width: number; height: number }, x: number, y: number) => {
          // The real one throws on a zero-size source; so does this.
          if (!img.width || !img.height) throw new Error('width or height of 0');
          drawn.push({ w: img.width, h: img.height, x, y });
        },
      };
    } as never;
    return drawn;
  }

  const sized = (w: number, h: number) => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ width: w, height: h, x: 0, y: 0, top: 0, left: 0, right: w, bottom: h, toJSON: () => ({}) });
    return el;
  };
  const block = (id: string, xywh: string, flavour = 'affine:image') => ({ id, xywh, flavour, index: id });

  it('is named, and the rest of the picture is still taken', async () => {
    const drawn = fakeCanvas();
    const els: Record<string, Element> = {
      good: sized(100, 100),
      flat: sized(0, 0), // not laid out: html2canvas would measure it at nothing
      angry: sized(100, 100), // the renderer refuses it
    };
    const board = { std: { view: { getBlock: (id: string) => els[id] ?? null } } };
    const clipboard = {
      toCanvas: async (bs: Array<{ id: string }>) => {
        if (bs[0]?.id === 'angry') throw new Error('Could not find edgeless block component.');
        return { width: 20, height: 20 };
      },
    };
    const undrawn: Array<{ id: string; reason: string }> = [];
    const canvas = await renderInPieces(
      board as never, clipboard as never,
      [block('good', '[0,0,100,100]'), block('flat', '[200,0,100,100]'), block('angry', '[400,0,100,100]')] as never,
      [], { x: 0, y: 0, w: 500, h: 100 }, 0.2, '#000', () => false, undrawn,
    );
    expect(canvas).toBeTruthy();
    expect(drawn).toHaveLength(1);
    expect(undrawn.map(u => u.id).sort()).toEqual(['angry', 'flat']);
    expect(undrawn.find(u => u.id === 'flat')!.reason).toMatch(/no size on the page/);
  });

  it('skips a piece that came back at no size instead of throwing for the whole capture', async () => {
    fakeCanvas();
    const els: Record<string, Element> = { a: sized(50, 50), b: sized(50, 50) };
    const board = { std: { view: { getBlock: (id: string) => els[id] ?? null } } };
    const clipboard = {
      toCanvas: async (bs: Array<{ id: string }>) => (bs[0]?.id === 'a' ? { width: 0, height: 0 } : { width: 9, height: 9 }),
    };
    const undrawn: Array<{ id: string; reason: string }> = [];
    await renderInPieces(
      board as never, clipboard as never,
      [block('a', '[0,0,50,50]'), block('b', '[60,0,50,50]')] as never,
      [], { x: 0, y: 0, w: 110, h: 50 }, 1, '#000', () => false, undrawn,
    );
    expect(undrawn).toEqual([{ id: 'a', reason: 'it rendered at no size' }]);
  });

  it('says plainly when nothing at all could be drawn', async () => {
    fakeCanvas();
    const board = { std: { view: { getBlock: () => sized(0, 0) } } };
    const clipboard = { toCanvas: async () => ({ width: 10, height: 10 }) };
    await expect(renderInPieces(
      board as never, clipboard as never, [block('x', '[0,0,10,10]')] as never,
      [], { x: 0, y: 0, w: 10, h: 10 }, 1, '#000', () => false, [],
    )).rejects.toThrow(/Nothing in that part of the board could be drawn.*background window/);
  });

  /**
   * 24 notes took 4 s; the same 24 with one frame around six ran past the 30 s
   * bound, because a frame sent the whole picture through one BlockSuite call
   * in which every clone carried every subject. A frame is now drawn as its own
   * box and never handed to the renderer.
   */
  it('draws a frame as a box and never sends it to the renderer', async () => {
    const rects: Array<[number, number, number, number]> = [];
    HTMLCanvasElement.prototype.getContext = function () {
      return {
        fillStyle: '', strokeStyle: '', lineWidth: 1,
        fillRect: () => {}, save: () => {}, restore: () => {},
        strokeRect: (x: number, y: number, w: number, h: number) => rects.push([x, y, w, h]),
        drawImage: () => {},
      };
    } as never;
    const els: Record<string, Element> = { n1: sized(100, 100), n2: sized(100, 100) };
    const board = { std: { view: { getBlock: (id: string) => els[id] ?? null } } };
    const rendered: string[] = [];
    const clipboard = {
      toCanvas: async (bs: Array<{ id: string }>) => { rendered.push(...bs.map(b => b.id)); return { width: 10, height: 10 }; },
    };
    const undrawn: Array<{ id: string; reason: string }> = [];
    await renderInPieces(
      board as never, clipboard as never,
      [
        { id: 'f', flavour: 'affine:frame', index: 'a0', xywh: '[0,0,1000,500]' },
        block('n1', '[100,100,100,100]'),
        block('n2', '[400,100,100,100]'),
      ] as never,
      [], { x: 0, y: 0, w: 1000, h: 500 }, 0.5, '#000', () => false, undrawn,
    );
    expect(rendered.sort()).toEqual(['n1', 'n2']);
    expect(undrawn).toEqual([]);
    // At the frame's place in the picture: (0 + export padding 5) * 0.5.
    expect(rects).toEqual([[2.5, 2.5, 500, 250]]);
  });

  it('hands a note over at the height it draws, not the 100 it stores', async () => {
    fakeCanvas();
    const note = {
      id: 'n', flavour: 'affine:note', index: 'a', xywh: '[0,0,400,100]',
      children: Array.from({ length: 10 }, () => ({ flavour: 'affine:paragraph', props: { type: 'text' }, text: { toString: () => 'A line that wraps across the width of the card, twice over at least.' } })),
    };
    const board = { std: { view: { getBlock: () => sized(400, 600) } } };
    let seen = '';
    const clipboard = {
      toCanvas: async (bs: Array<{ xywh: string }>) => { seen = bs[0].xywh; return { width: 10, height: 10 }; },
    };
    await renderInPieces(
      board as never, clipboard as never, [note] as never,
      [], { x: 0, y: 0, w: 400, h: 600 }, 1, '#000', () => false, [],
    );
    const [, , w, h] = JSON.parse(seen) as number[];
    expect(w).toBe(400);
    expect(h).toBeGreaterThan(100);
  });
});

describe('small helpers', () => {
  it('knows a canvas that can be drawn from', () => {
    expect(drawable({ width: 0, height: 10 })).toBe(false);
    expect(drawable(undefined)).toBe(false);
    expect(drawable({ width: 1, height: 1 })).toBe(true);
  });

  it('knows an element with a box', () => {
    expect(hasBox(null)).toBe(false);
    expect(hasBox(document.createElement('div'))).toBe(false);
  });
});
