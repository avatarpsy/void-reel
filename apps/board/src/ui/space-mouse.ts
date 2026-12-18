/**
 * SpaceMouse on the board: pan and zoom the canvas with a 3Dconnexion 3D mouse.
 *
 * ── THROUGH THE DRIVER, NOT THE DEVICE ───────────────────────────────────────
 * Everyone with a SpaceMouse has 3Dconnexion's driver (3DxWare 10), and the
 * driver already serves web pages: its Navigation Library Server listens on this
 * computer, and 3Dconnexion's own client (`@3dconnexion/3dconnexionjs`) talks to
 * it — the way Onshape does. That makes the board a native 3D-mouse app: the
 * user's own speed, direction and button settings apply, the 3Dconnexion panel
 * lists "Voidspace Board", and the driver stops sending its stand-in scroll-wheel
 * events while the board has focus. Reading the raw device over WebHID instead
 * would mean a device picker, none of the user's settings, and every tilt arriving
 * twice — once from us and once as the driver's emulated wheel.
 *
 * ── A FLAT CANVAS IS THE LIBRARY'S 2D MODE ───────────────────────────────────
 * An orthographic view that cannot rotate is "pan-zoom" to the library. It reads
 * and writes two things: where the camera is (the view matrix, whose translation
 * is the board's centre) and how much it sees (the view extents, whose width is
 * the screen's width over the zoom). The library's y runs up and the board's
 * down, so y changes sign on the way across, and nowhere else.
 *
 * ── WHEN IT CONNECTS ─────────────────────────────────────────────────────────
 * The server is on this computer, and Chrome asks the user before a website may
 * reach one ("Local network access"). So the board connects by itself only where
 * that is already allowed, or where the browser has no such question. Asking on
 * page load would put that question in front of everyone, SpaceMouse or not, so
 * the first time is `connectSpaceMouse()`, from the toolbar's SpaceMouse button
 * (founder's choice, 3 Nov 2026: an icon after Focus, lit while connected, with
 * the credit 3Dconnexion's licence requires in its tooltip).
 *
 * ── THE TAB'S FOCUS, NOT THE FRAME'S ─────────────────────────────────────────
 * The library tells the driver "this app is active" from the board window's own
 * focus. On voidspace.ai the board is a frame inside the app page, so a click on
 * the page around it (the side panel, the chat box) blurred the frame and the
 * driver went quiet while the button still said connected (founder, 3 Nov 2026:
 * "it stopped working"). So the board is active whenever its browser tab is.
 */
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';

import type { MountedBoard } from '../blocksuite/editor';
import { isCanvasFramed } from './focus-lock';
import { contentBounds } from './viewport';

/** What the 3Dconnexion panel calls us. */
const APP_NAME = 'Voidspace Board';
/** Near and far planes. A flat canvas has no depth; any span around z = 0 works. */
const DEPTH = 1000;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Where 3DxWare's Navigation Library Server listens (fixed by the driver and its library). */
const NL_HOST = '127.51.68.120';
const NL_PORT = 8181;
/** How long the 3D mouse may take to be set up once the server has answered. */
const CONNECT_WAIT_MS = 5_000;
/** At most one quiet retry per this long, when the window regains focus. */
const RETRY_MS = 30_000;

/** Raised on `document` when the connection comes or goes; `detail` is true while connected. */
export const SPACE_MOUSE_EVENT = 'voidspace-space-mouse';
/** The attribution 3Dconnexion's SDK licence requires, word for word. */
export const SPACE_MOUSE_CREDIT = '3D input device development tools and related technology are provided under license from 3Dconnexion. © 3Dconnexion 1992 - 2025. All rights reserved.';

function announce(connected: boolean): void {
  document.dispatchEvent(new CustomEvent(SPACE_MOUSE_EVENT, { detail: connected }));
}

/** The view as the board has it, in board units. */
export interface View2D { centerX: number; centerY: number; zoom: number; width: number; height: number }

/** The camera's pose for the library: no rotation, over the centre, y flipped. Column-major. */
export function toViewMatrix(v: View2D): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, v.centerX, -v.centerY, 0, 1];
}

/** What the camera sees: the screen, in board units, around the camera. */
export function toViewExtents(v: View2D): number[] {
  const w = v.width / v.zoom / 2;
  const h = v.height / v.zoom / 2;
  return [-w, -h, -DEPTH, w, h, DEPTH];
}

/** The board's centre, from a view matrix the library wrote. */
export function centerFromMatrix(m: number[]): { x: number; y: number } {
  return { x: m[12]!, y: -m[13]! };
}

/** The board's zoom, from view extents the library wrote. */
export function zoomFromExtents(e: number[], screenWidth: number): number {
  return screenWidth / Math.max(1e-6, e[3]! - e[0]!);
}

/**
 * May this page reach a service on this computer without asking?
 *
 * 'none' where the browser has no such permission at all (Firefox, Safari, older
 * Chrome): there is nothing to ask, so connecting is silent. Two names, because
 * Chrome renamed it.
 */
async function loopbackGate(): Promise<PermissionState | 'none'> {
  for (const name of ['loopback-network', 'local-network-access']) {
    try {
      return (await navigator.permissions.query({ name } as unknown as PermissionDescriptor)).state;
    } catch { /* this browser has no permission by that name */ }
  }
  return 'none';
}

/**
 * Is 3Dconnexion's server listening on this computer? The same address its
 * library asks first; an opaque reply is enough to know someone is there.
 */
async function driverAnswers(): Promise<boolean> {
  try {
    await fetch(`https://${NL_HOST}:${NL_PORT}/3dconnexion/nlproxy`, { mode: 'no-cors', cache: 'no-store' });
    return true;
  } catch {
    return false;
  }
}

let connectNow: (() => Promise<boolean>) | null = null;

/**
 * Connect now — from a click, which is when Chrome may ask. Resolves false when
 * no 3Dconnexion driver answered (none installed, or the user said no).
 */
export function connectSpaceMouse(): Promise<boolean> {
  return connectNow ? connectNow() : Promise.resolve(false);
}

export function installSpaceMouse(board: MountedBoard): () => void {
  // No 3D mouse on a phone or a tablet.
  if (!window.matchMedia?.('(pointer: fine)').matches) return () => {};

  const gfx = board.std.get(GfxControllerIdentifier);
  const view = (): View2D => {
    const vp = gfx.viewport;
    return { centerX: vp.centerX, centerY: vp.centerY, zoom: vp.zoom || 1, width: vp.width || 1, height: vp.height || 1 };
  };

  // Where the arrow is, for zooming towards it.
  let pointer: [number, number] | null = null;
  const onPointer = (e: PointerEvent) => { pointer = [e.clientX, e.clientY]; };
  window.addEventListener('pointermove', onPointer, { passive: true });

  /** The connected 3D mouse, or null. */
  let mouse: InstanceType<typeof import('@3dconnexion/3dconnexionjs')._3Dconnexion> | null = null;
  let attempt: Promise<boolean> | null = null;
  let lastTry = 0;

  // The navigation model: what the library reads and writes. Anything it asks
  // for that is not here, it is told is unknown, and it carries on.
  const model = {
    onStartMotion: () => {},
    onStopMotion: () => {},
    getCoordinateSystem: () => IDENTITY,
    getFrontView: () => IDENTITY,
    getPerspective: () => false,
    getViewRotatable: () => false,
    getConstructionPlane: () => [0, 0, 1, 0],
    getSelectionEmpty: () => true,
    getViewMatrix: () => toViewMatrix(view()),
    getViewExtents: () => toViewExtents(view()),
    // Not while a document is open in focus: it holds the view where it is.
    setViewMatrix: (m: number[]) => {
      if (isCanvasFramed()) return;
      const c = centerFromMatrix(m);
      gfx.viewport.setCenter(c.x, c.y);
    },
    setViewExtents: (e: number[]) => {
      if (isCanvasFramed()) return;
      gfx.viewport.setZoom(zoomFromExtents(e, view().width));
    },
    // What the 3D mouse's Fit button frames: everything, or the view on an empty board.
    getModelExtents: () => {
      const b = contentBounds(gfx as never);
      if (!b) { const x = toViewExtents(view()); const v = view(); return [v.centerX + x[0]!, -v.centerY + x[1]!, -1, v.centerX + x[3]!, -v.centerY + x[4]!, 1]; }
      return [b.x, -(b.y + b.h), -1, b.x + b.w, -b.y, 1];
    },
    getPointerPosition: () => {
      const v = view();
      const [x, y] = pointer ? gfx.viewport.toModelCoordFromClientCoord(pointer) : [v.centerX, v.centerY];
      return [x, -y!, 0];
    },
  };

  function connect(): Promise<boolean> {
    if (mouse) return Promise.resolve(true);
    if (attempt) return attempt;
    lastTry = Date.now();
    attempt = (async () => {
      try {
        // Asked first and plainly, because the library never says when nobody is
        // there. This fails at once with no driver, and waits as long as Chrome's
        // question is open — so a slow "Allow" is not mistaken for a "no".
        if (!await driverAnswers()) return false;
        const { _3Dconnexion } = await import('@3dconnexion/3dconnexionjs');
        return await new Promise<boolean>(resolve => {
          const inst: NonNullable<typeof mouse> = new _3Dconnexion({
            ...model,
            onConnect: () => inst.create3dmouse(window, APP_NAME),
            on3dmouseCreated: () => { mouse = inst; announce(true); sync(); resolve(true); },
            onDisconnect: () => {
              if (mouse === inst) { mouse = null; announce(false); }
              resolve(false);
            },
          });
          inst.connect();
          setTimeout(() => resolve(false), CONNECT_WAIT_MS);
        });
      } catch {
        return false;
      } finally {
        attempt = null;
      }
    })();
    return attempt;
  }
  connectNow = connect;

  /** The page the board sits in: the app's page when framed in it, else its own. */
  const host = (): Window => {
    try { void window.top!.document; return window.top!; } catch { return window; }
  };
  /** Whether the tab is focused, on the board or anywhere around it. */
  const tabFocused = (): boolean => {
    try { return host().document.hasFocus(); } catch { return document.hasFocus(); }
  };
  // After the library's own blur (registered first), say "still active" while the
  // focus has only moved within the tab; and follow the host page's focus too.
  const sync = () => setTimeout(() => {
    if (!mouse) return;
    if (tabFocused()) mouse.focus(); else mouse.blur();
  }, 0);
  const page = host();
  window.addEventListener('blur', sync);
  if (page !== window) { page.addEventListener('focus', sync); page.addEventListener('blur', sync); }

  /** Connect without asking anyone — only where nothing will be asked. */
  async function quietly(): Promise<void> {
    const gate = await loopbackGate();
    if (gate === 'granted' || gate === 'none') void connect();
  }
  void quietly();

  // The driver may start after the board did (a SpaceMouse plugged in later).
  const onFocus = () => {
    if (!mouse && Date.now() - lastTry > RETRY_MS) void quietly();
  };
  window.addEventListener('focus', onFocus);

  return () => {
    window.removeEventListener('pointermove', onPointer);
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('blur', sync);
    if (page !== window) { page.removeEventListener('focus', sync); page.removeEventListener('blur', sync); }
    try { mouse?.delete3dmouse(); } catch { /* already gone */ }
    mouse = null;
    connectNow = null;
  };
}
