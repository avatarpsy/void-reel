/**
 * The viewer, driven the way a person drives it.
 *
 * WHAT THESE PIN. A shot with five takes asks one question — "which of these?" —
 * and until now the card could not show you any of them: a click chose a take
 * you had only seen as a 104px poster, and the only way to actually WATCH one
 * was to drag it out onto the canvas. Opening one and paging through the rest is
 * the answer, and every rule below is one that made it wrong when it was missing.
 *
 * Real DOM (happy-dom) and a real store, because what broke here was always the
 * seam between them: which list an id belongs to, and what the document says
 * after a write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestBoard, type TestBoard } from '../blocksuite/test-board';
import { writeBlockMeta } from '../board/board-meta';
import { __setToken } from '../board/parent-auth';
import { takeAsMedia, type ShotTake } from '../shot/model';
import { addTake, chooseTake, createShots, readShot } from '../shot/shots';
import { downloadName, installMediaInspector } from './media-inspector';
import type { MountedBoard } from '../blocksuite/editor';

function take(over: Partial<ShotTake> = {}): Omit<ShotTake, 'id'> {
  return {
    src: 'https://example.test/proxy.mp4',
    url: 'https://example.test/master.mp4',
    poster: 'https://example.test/poster.jpg',
    kind: 'video',
    durationSec: 5,
    status: 'ready',
    createdAt: '2026-08-15T10:00:00.000Z',
    source: 'generated',
    ...over,
  };
}

let board: TestBoard;
let container: HTMLElement;
let dispose: () => void;
let shotId: string;

function mounted(): MountedBoard {
  return board as unknown as MountedBoard;
}

/** Click a take tile the way the card does — one event carrying the item and the
 *  row it came out of. The viewer works the rest out from the document. */
function openTake(t: ShotTake): void {
  const host = document.createElement('div');
  host.dataset.blockId = shotId;
  container.append(host);
  host.dispatchEvent(new CustomEvent('voidspace-open-media', {
    detail: { media: takeAsMedia(t), row: 'takes' },
    bubbles: true,
  }));
}

/**
 * `open` is async — it takes a fresh token before painting, because an element
 * `src` cannot carry an Authorization header. A microtask is not enough to get
 * past that await, so every gesture here is followed by a real turn of the loop.
 */
function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function dialog(): HTMLElement | null {
  const el = container.querySelector<HTMLElement>('.vs-inspect');
  return el && !el.hidden ? el : null;
}

function stageSrc(): string {
  return dialog()?.querySelector('video, img, audio')?.getAttribute('src') ?? '';
}

function click(selector: string): void {
  dialog()?.querySelector<HTMLElement>(selector)?.click();
}

beforeEach(() => {
  // A synchronous token, so `open` does not spend the parent-auth backoff
  // waiting for a page that is not there. It also has to be OUR host to be
  // appended, and example.test is not — so `?t=` never appears below.
  __setToken('tok');
  board = makeTestBoard();
  container = document.createElement('div');
  document.body.append(container);
  dispose = installMediaInspector(mounted(), container);
  [shotId] = createShots(board.std, board.surfaceId, ['Wide']);
});

afterEach(() => {
  dispose();
  container.remove();
  __setToken(null);
});

describe('opening a take', () => {
  it('shows it on the stage, playing the proxy and not the master', async () => {
    // A take used to have nowhere to be watched. `src` is the display variant —
    // the recurring silent bug in this codebase is it and `url` being swapped,
    // and here that means the dialog streaming a 4K master to answer "which of
    // these five".
    const id = addTake(board.std, shotId, take());
    const t = readShot(board.std, shotId)!.takes.find(x => x.id === id)!;

    openTake(t);
    await settle();

    expect(dialog()).not.toBeNull();
    expect(stageSrc()).toBe('https://example.test/proxy.mp4');
  });

  it('offers the choice, and says so once it has been made', async () => {
    const a = addTake(board.std, shotId, take({ label: 'one' }));
    addTake(board.std, shotId, take({ label: 'two' }));
    // Something else is chosen, so the open one is not.
    chooseTake(board.std, shotId, readShot(board.std, shotId)!.takes[1]!.id);

    const t = readShot(board.std, shotId)!.takes.find(x => x.id === a)!;
    openTake(t);
    await settle();

    const use = dialog()!.querySelector<HTMLButtonElement>('[data-take-use]')!;
    expect(use.disabled).toBe(false);

    use.click();
    await settle();

    expect(readShot(board.std, shotId)!.chosenTakeId).toBe(a);
    // Repaints in place rather than closing: picking one is rarely the last
    // thing somebody does while comparing five.
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelector<HTMLButtonElement>('[data-take-use]')!.disabled).toBe(true);
  });

  it('walks the row with the chevrons, and wraps at the end', async () => {
    for (const label of ['one', 'two', 'three']) {
      addTake(board.std, shotId, take({ label, src: `https://example.test/${label}.mp4` }));
    }
    const takes = readShot(board.std, shotId)!.takes;

    openTake(takes[0]!);
    await settle();
    expect(dialog()!.querySelector('.vs-inspect__count')!.textContent).toContain('1 / 3');

    click('[data-page="1"]');
    await settle();
    expect(stageSrc()).toBe('https://example.test/two.mp4');

    // WRAPS. A dead arrow at the end of a carousel reads as a broken button
    // rather than as an edge.
    click('[data-page="1"]');
    await settle();
    click('[data-page="1"]');
    await settle();
    expect(stageSrc()).toBe('https://example.test/one.mp4');
  });

  it('only walks the takes that finished', async () => {
    // A running take is a poster that does not exist yet and a failed one is a
    // sentence. Paging into either lands on an empty stage with a dead player.
    addTake(board.std, shotId, take({ label: 'done' }));
    addTake(board.std, shotId, take({ label: 'busy', status: 'running' }));
    addTake(board.std, shotId, take({ label: 'broke', status: 'failed' }));

    openTake(readShot(board.std, shotId)!.takes[0]!);
    await settle();

    // One ready take means no row to walk, so no chevrons at all.
    expect(dialog()!.querySelector('[data-page]')).toBeNull();
    expect(dialog()!.querySelector('.vs-inspect__count')).toBeNull();
  });

  it('discards, then shows what slid into the slot', async () => {
    for (const label of ['one', 'two']) {
      addTake(board.std, shotId, take({ label, src: `https://example.test/${label}.mp4` }));
    }
    const takes = readShot(board.std, shotId)!.takes;

    openTake(takes[0]!);
    await settle();
    click('[data-take-drop]');
    await settle();

    expect(readShot(board.std, shotId)!.takes.map(t => t.label)).toEqual(['two']);
    // Still open, on the survivor — "throw away the three bad ones" must not be
    // three round trips through the strip.
    expect(stageSrc()).toBe('https://example.test/two.mp4');
  });

  it('closes when the last one is discarded', async () => {
    const id = addTake(board.std, shotId, take());
    openTake(readShot(board.std, shotId)!.takes.find(t => t.id === id)!);
    await settle();

    click('[data-take-drop]');
    await settle();

    expect(dialog()).toBeNull();
  });

  it('offers no trim bar — a take is what the shot produced', async () => {
    /**
     * `trimMedia` addresses a reference inside a shot's `media` list. A take is
     * in `takes`, so every drag of a handle was written nowhere and the bar
     * sprang back on the next repaint: a control that cannot keep what you set
     * it to is worse than an absent one.
     */
    const id = addTake(board.std, shotId, take());
    openTake(readShot(board.std, shotId)!.takes.find(t => t.id === id)!);
    await settle();

    expect(dialog()!.querySelector('[data-trim]')).toBeNull();
  });
});

describe('opening a reference', () => {
  it('pages through the shot it belongs to', async () => {
    // Same gesture, same viewer, different row. A reference keeps its fields and
    // its trim; what it gains is the ability to compare it with its neighbours.
    const shot = readShot(board.std, shotId)!;
    expect(shot).not.toBeNull();

    const host = document.createElement('div');
    host.dataset.blockId = shotId;
    container.append(host);

    const media = [
      { id: 'm1', kind: 'image' as const, role: 'reference' as const,
        src: 'https://example.test/a.png', url: 'https://example.test/a.png', name: 'a' },
      { id: 'm2', kind: 'image' as const, role: 'reference' as const,
        src: 'https://example.test/b.png', url: 'https://example.test/b.png', name: 'b' },
    ];
    board.store.updateBlock(board.store.getBlock(shotId)!.model, { media });

    host.dispatchEvent(new CustomEvent('voidspace-open-media', {
      detail: { media: media[0], row: 'media' }, bubbles: true,
    }));
    await settle();

    expect(dialog()!.querySelector('.vs-inspect__count')!.textContent).toContain('1 / 2');
    click('[data-page="1"]');
    await settle();
    expect(stageSrc()).toBe('https://example.test/b.png');
  });
});

describe('when a file will not load', () => {
  it('says so without stranding the rest of the row', async () => {
    /**
     * The message used to be written over the stage's whole contents, which took
     * the ‹ › chevrons with it: a shot whose second take had a dead link became
     * a dead end, and the only way past it was to close the dialog and open a
     * different tile. One broken file must not strand the four that are fine.
     */
    for (const label of ['one', 'two']) {
      addTake(board.std, shotId, take({ label, src: `https://example.test/${label}.mp4` }));
    }
    openTake(readShot(board.std, shotId)!.takes[0]!);
    await settle();

    dialog()!.querySelector('video')!.dispatchEvent(new Event('error'));
    await settle();

    expect(dialog()!.querySelector('.vs-inspect__fail')).not.toBeNull();
    expect(dialog()!.querySelectorAll('[data-page]').length).toBe(2);

    click('[data-page="1"]');
    await settle();
    expect(stageSrc()).toBe('https://example.test/two.mp4');
  });
});

describe('the playhead clamp', () => {
  /**
   * WHAT THIS PREVENTS, precisely.
   *
   * `trimWindow` on an item whose duration is unknown returns
   * `{ start: 0, end: 0 }` — an EMPTY window, not an absent one. The clamp loop
   * read that as "everything past frame zero is out of bounds" and dragged the
   * playhead back to zero sixty times a second. The video really was playing:
   * decoding, showing a pause button, reporting `0:00 / 0:05`, and never moving.
   *
   * Every clip on the canvas hit it, because a canvas block has no shot — so
   * `commitTrim` had nowhere to record the duration it had just measured.
   */
  function stage(): HTMLVideoElement {
    return dialog()!.querySelector('video')!;
  }

  /** What `open` wires to `loadedmetadata`, driven with a duration the way a
   *  real element reports one. */
  async function reportDuration(seconds: number): Promise<void> {
    const v = stage();
    Object.defineProperty(v, 'duration', { value: seconds, configurable: true });
    v.dispatchEvent(new Event('loadedmetadata'));
    await settle();
  }

  it('does not run for an untrimmed canvas clip', async () => {
    const host = document.createElement('div');
    container.append(host);
    const meta = { kind: 'video' as const, originalUrl: 'https://example.test/canvas.mp4' };
    writeBlockMeta(board.doc, 'canvas-1', meta);
    board.store.addBlock('affine:attachment', {
      name: 'canvas.mp4', type: 'video/mp4', size: 1, xywh: '[0,0,360,203]', index: 'a1',
    }, board.surfaceId);

    host.dispatchEvent(new CustomEvent('voidspace-open-block', {
      detail: { blockId: 'canvas-1' }, bubbles: true,
    }));
    await settle();

    await reportDuration(5);

    // Playback moves and stays moved. Under the old loop this snapped to 0.
    stage().currentTime = 2.5;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(stage().currentTime).toBe(2.5);
  });

  it('still holds a genuinely trimmed reference inside its window', async () => {
    // The clamp is the whole point of the trim bar — turning it off for the
    // untrimmed case must not turn it off for the case it was written for.
    const media = [{
      id: 'm1', kind: 'video' as const, role: 'reference' as const,
      src: 'https://example.test/ref.mp4', url: 'https://example.test/ref.mp4',
      name: 'ref', durationSec: 10, inSec: 4, outSec: 6,
    }];
    board.store.updateBlock(board.store.getBlock(shotId)!.model, { media });

    const host = document.createElement('div');
    host.dataset.blockId = shotId;
    container.append(host);
    host.dispatchEvent(new CustomEvent('voidspace-open-media', {
      detail: { media: media[0], row: 'media' }, bubbles: true,
    }));
    await settle();
    await reportDuration(10);

    stage().currentTime = 9;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(stage().currentTime).toBe(4);
  });
});

/**
 * DOUBLE-CLICKING A PICTURE THE USER BROUGHT THEMSELVES.
 *
 * Reported as "PNGs don't open, JPGs do". The format was a coincidence: the JPGs
 * were Library/URL images (`vsmedia:` sourceId, or `originalUrl` in meta) and the
 * PNGs were files dragged off the desktop. Those are stored by content key in the
 * board's own blob store and carry NO url anywhere — `media-storage` writes
 * `{ name, kind }` and nothing else — so the viewer found no `src`, returned
 * false, and the double-click fell through to BlockSuite as if nothing was there.
 */
describe('double-clicking a local picture on the canvas', () => {
  const KEY = 'local-sha256-abc';

  function placeLocal(flavour: 'affine:image' | 'affine:attachment', props: Record<string, unknown> = {}): string {
    return board.store.addBlock(flavour, {
      sourceId: KEY, xywh: '[0,0,420,420]', index: 'a1', size: 1,
      ...props,
    }, board.surfaceId);
  }

  async function dblclick(id: string): Promise<boolean> {
    const host = document.createElement('div');
    host.dataset.blockId = id;
    const inner = document.createElement('img');
    host.append(inner);
    container.append(host);
    const e = new MouseEvent('dblclick', { bubbles: true, cancelable: true });
    inner.dispatchEvent(e);
    await settle();
    return e.defaultPrevented;
  }

  function stubLocalStore(): string[] {
    const asked: string[] = [];
    const native = board.workspace.blobSource.native!;
    native.previewUrl = async (key: string) => { asked.push(key); return `blob:full/${key}`; };
    return asked;
  }

  it('opens a dropped PNG at full resolution from the board blob store', async () => {
    const asked = stubLocalStore();
    const id = placeLocal('affine:image');
    // Exactly what `media-storage.insert` records for a dropped file.
    writeBlockMeta(board.doc, id, { name: 'Cosmic Blue Mystic Character Sheet.png', kind: 'image', createdBy: 'user' });

    expect(await dblclick(id)).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(asked).toEqual([KEY]);
    expect(stageSrc()).toBe(`blob:full/${KEY}`);
    expect(dialog()!.querySelector('.vs-inspect__name')!.textContent).toBe('Cosmic Blue Mystic Character Sheet.png');
  });

  it('opens an image block that has no board meta at all', async () => {
    // Pasted through BlockSuite's own path, or placed by an older build.
    const asked = stubLocalStore();
    const id = placeLocal('affine:image');

    expect(await dblclick(id)).toBe(true);
    expect(asked).toEqual([KEY]);
    expect(stageSrc()).toBe(`blob:full/${KEY}`);
  });

  it('opens an image stored as an attachment, by its MIME type', async () => {
    const asked = stubLocalStore();
    const id = placeLocal('affine:attachment', { name: 'sheet.webp', type: 'image/webp' });

    expect(await dblclick(id)).toBe(true);
    expect(asked).toEqual([KEY]);
    expect(dialog()!.querySelector('img')).not.toBeNull();
  });

  it('still opens a Library image by its full-quality url, not the blob store', async () => {
    const asked = stubLocalStore();
    const id = placeLocal('affine:image', { sourceId: 'vsmedia:x' });
    writeBlockMeta(board.doc, id, { kind: 'image', originalUrl: 'https://example.test/engineer45.jpg' });

    expect(await dblclick(id)).toBe(true);
    expect(asked).toEqual([]);
    expect(stageSrc()).toBe('https://example.test/engineer45.jpg');
  });

  it('walks every picture on the board in reading order, with the arrows and a swipe', async () => {
    // Founder, 28 Nov 2026: "slide between different media on board like arrow buttons".
    const at = (x: number, y: number, name: string) => {
      const id = placeLocal('affine:image', { sourceId: `vsmedia:${name}`, xywh: `[${x},${y},200,200]` });
      writeBlockMeta(board.doc, id, { kind: 'image', name, originalUrl: `https://example.test/${name}.jpg` });
      return id;
    };
    at(600, 0, 'b');
    const first = at(0, 10, 'a');   // same row as b, further left
    at(0, 400, 'c');

    expect(await dblclick(first)).toBe(true);
    const name = () => dialog()!.querySelector('.vs-inspect__name')!.textContent;
    expect(dialog()!.querySelector('.vs-inspect__count')!.textContent).toBe('1 / 3');
    (dialog()!.querySelector('[data-page="1"]') as HTMLButtonElement).click();
    await settle();
    expect(name()).toBe('b');

    const stage = dialog()!.querySelector('.vs-inspect__stage') as HTMLElement;
    const touch = (type: string, x: number) => stage.dispatchEvent(new PointerEvent(type, {
      bubbles: true, pointerType: 'touch', pointerId: 7, clientX: x, clientY: 300,
    }));
    touch('pointerdown', 300);
    touch('pointermove', 200);
    touch('pointerup', 120);   // a quick swipe left: the next one
    await settle();
    expect(name()).toBe('c');
  });

  it('leaves a non-media block to the editor', async () => {
    const id = board.store.addBlock('affine:note', { xywh: '[0,0,100,100]', index: 'a2' }, board.pageId);
    expect(await dblclick(id)).toBe(false);
    expect(dialog()).toBeNull();
  });
});

/**
 * Founder, 3 Nov 2026: "when i open an image or music or video, i want to see
 * the option to download it." The viewer had no way to save what it shows.
 */
describe('downloading what is open', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('saves the full-quality file, not the proxy, under its name', async () => {
    const fetched: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response(new Blob(['x'], { type: 'video/mp4' }), { status: 200 });
    });
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });

    const id = addTake(board.std, shotId, take({ label: 'Wide take 2' }));
    openTake(readShot(board.std, shotId)!.takes.find(x => x.id === id)!);
    await settle();
    click('[data-download]');
    await settle();
    await settle();

    expect(fetched).toEqual(['https://example.test/master.mp4']);
    expect(saved).toEqual(['Wide take 2.mp4']);
  });

  it('names the file from what it is called and what it is', () => {
    expect(downloadName('Psy profile picture v1', 'image', 'blob:x', 'image/png')).toBe('Psy profile picture v1.png');
    // The url's extension wins over the type, ignoring a signed query.
    expect(downloadName('Hero', 'image', 'https://cdn.test/a/hero.jpg?sig=a.b.c', 'image/webp')).toBe('Hero.jpg');
    expect(downloadName('Theme', 'audio', 'https://x.test/api/track', 'audio/mpeg')).toBe('Theme.mp3');
    expect(downloadName('Theme', 'audio', 'blob:y', 'audio/mp4')).toBe('Theme.m4a');
    // A name that already has one keeps it; characters no disk accepts go.
    expect(downloadName('sheet.webp', 'image', 'blob:z', 'image/webp')).toBe('sheet.webp');
    expect(downloadName('a/b: c?', 'video', 'blob:z', 'application/octet-stream')).toBe('a b c.mp4');
  });
});
