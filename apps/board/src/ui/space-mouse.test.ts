/**
 * SpaceMouse support, without a SpaceMouse.
 *
 * The 3Dconnexion library is replaced by a stand-in that records what the board
 * gives it and calls back the way the driver does, so these pin the two things
 * that matter: the board only connects by itself when nobody will be asked, and
 * what the driver writes moves the canvas the right way round.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MountedBoard } from '../blocksuite/editor';

/** What the fake library saw: the navigation model, and the name we gave. */
const seen: { model: Record<string, (...a: never[]) => unknown> | null; appName: string; connects: number; focus: boolean[] } =
  { model: null, appName: '', connects: 0, focus: [] };

vi.mock('@3dconnexion/3dconnexionjs', () => ({
  _3Dconnexion: class {
    connected = false;
    constructor(private client: Record<string, (...a: unknown[]) => unknown>) { seen.model = client as never; }
    connect() {
      seen.connects++;
      // The driver answers, then the 3D mouse is created.
      setTimeout(() => { this.connected = true; this.client.onConnect!(); }, 0);
      return 1;
    }
    create3dmouse(_view: unknown, name: string) {
      seen.appName = name;
      setTimeout(() => this.client.on3dmouseCreated!(), 0);
    }
    delete3dmouse() {}
    focus() { seen.focus.push(true); }
    blur() { seen.focus.push(false); }
  },
}));

const { installSpaceMouse, connectSpaceMouse, toViewMatrix, toViewExtents, centerFromMatrix, zoomFromExtents, SPACE_MOUSE_EVENT } =
  await import('./space-mouse');

/** A viewport that keeps what it is told, like BlockSuite's. */
function fakeBoard() {
  const vp = {
    centerX: 100, centerY: 50, zoom: 2, width: 800, height: 600,
    setCenter(x: number, y: number) { this.centerX = x; this.centerY = y; },
    setZoom(z: number) { this.zoom = Math.max(0.1, Math.min(6, z)); },
    toModelCoordFromClientCoord([x, y]: [number, number]) { return [x, y]; },
  };
  const gfx = { viewport: vp, gfxElements: [{ xywh: '[0,0,400,300]' }] };
  return { board: { std: { get: () => gfx } } as unknown as MountedBoard, vp };
}

function permission(state: PermissionState | 'unknown') {
  vi.spyOn(navigator.permissions, 'query').mockImplementation(async () => {
    if (state === 'unknown') throw new TypeError('no such permission');
    return { state } as PermissionStatus;
  });
}

const settle = () => new Promise(r => setTimeout(r, 5));
let dispose: () => void = () => {};

/** The driver's server: there (an opaque reply), or nothing listening (the fetch throws). */
function driver(there: boolean) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    if (!there) throw new TypeError('Failed to fetch');
    return new Response(null, { status: 200 });
  });
}

beforeEach(() => {
  seen.model = null; seen.appName = ''; seen.connects = 0; seen.focus = [];
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  driver(true);
});
afterEach(() => { dispose(); vi.restoreAllMocks(); });

describe('the view, as the library reads and writes it', () => {
  it('round-trips the centre, flipping y', () => {
    const v = { centerX: 120, centerY: -40, zoom: 1.5, width: 900, height: 600 };
    expect(centerFromMatrix(toViewMatrix(v))).toEqual({ x: 120, y: -40 });
    expect(toViewMatrix(v)[13]).toBe(40);
  });

  it('round-trips the zoom through the view extents', () => {
    const v = { centerX: 0, centerY: 0, zoom: 1.5, width: 900, height: 600 };
    const e = toViewExtents(v);
    expect(e[3]! - e[0]!).toBeCloseTo(600);
    expect(zoomFromExtents(e, 900)).toBeCloseTo(1.5);
  });
});

describe('connecting', () => {
  it('connects by itself where the browser already allows it, as "Voidspace Board"', async () => {
    permission('granted');
    const { board } = fakeBoard();
    const states: boolean[] = [];
    document.addEventListener(SPACE_MOUSE_EVENT, e => states.push((e as CustomEvent<boolean>).detail));
    dispose = installSpaceMouse(board);
    await settle();
    expect(seen.connects).toBe(1);
    expect(seen.appName).toBe('Voidspace Board');
    // The toolbar button lights up from this.
    expect(states).toEqual([true]);
  });

  it('connects by itself where the browser never asks (no such permission)', async () => {
    permission('unknown');
    dispose = installSpaceMouse(fakeBoard().board);
    await settle();
    expect(seen.connects).toBe(1);
  });

  it('does not connect on load where Chrome would ask — only on a click', async () => {
    permission('prompt');
    dispose = installSpaceMouse(fakeBoard().board);
    await settle();
    expect(seen.connects).toBe(0);

    expect(await connectSpaceMouse()).toBe(true);
    expect(seen.connects).toBe(1);
  });

  it('says no straight away when no driver is listening, without loading the library', async () => {
    permission('prompt');
    const asked = driver(false);
    dispose = installSpaceMouse(fakeBoard().board);
    const started = Date.now();
    expect(await connectSpaceMouse()).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(asked.mock.calls[0]![0]).toBe('https://127.51.68.120:8181/3dconnexion/nlproxy');
    expect(seen.connects).toBe(0);
  });

  it('stays off on a phone or tablet', async () => {
    permission('granted');
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList);
    dispose = installSpaceMouse(fakeBoard().board);
    await settle();
    expect(seen.connects).toBe(0);
  });
});

describe('which app the driver drives', () => {
  it('stays active when focus moves to the page around the board, not when the tab loses it', async () => {
    permission('granted');
    dispose = installSpaceMouse(fakeBoard().board);
    await settle();
    const focused = vi.spyOn(document, 'hasFocus');

    // A click on the chat box beside the board: the frame blurs, the tab is still focused.
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event('blur'));
    await settle();
    expect(seen.focus.at(-1)).toBe(true);

    // Another window in front: the driver may go to another app.
    focused.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await settle();
    expect(seen.focus.at(-1)).toBe(false);
  });
});

describe('moving the 3D mouse', () => {
  it('pans and zooms the board with what the driver writes', async () => {
    permission('granted');
    const { board, vp } = fakeBoard();
    dispose = installSpaceMouse(board);
    await settle();
    const m = seen.model!;

    // The driver starts from what the board reports…
    expect(m.getViewMatrix!()).toEqual(toViewMatrix({ centerX: 100, centerY: 50, zoom: 2, width: 800, height: 600 }));
    expect(m.getPerspective!()).toBe(false);
    expect(m.getViewRotatable!()).toBe(false);

    // …and writes back: up in its world is up the board, i.e. a smaller y.
    (m.setViewMatrix as (x: number[]) => void)([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 130, -20, 0, 1]);
    expect([vp.centerX, vp.centerY]).toEqual([130, 20]);

    // Half the width visible → twice the zoom.
    const e = m.getViewExtents!() as number[];
    (m.setViewExtents as (x: number[]) => void)(e.map(v => v / 2));
    expect(vp.zoom).toBeCloseTo(4);
  });

  it('frames what is on the board for the Fit button, y flipped', async () => {
    permission('granted');
    dispose = installSpaceMouse(fakeBoard().board);
    await settle();
    expect(seen.model!.getModelExtents!()).toEqual([0, -300, -1, 400, -0, 1]);
  });
});
