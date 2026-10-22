/**
 * BIG DOCUMENT WRITES THAT DO NOT FREEZE THE TAB.
 *
 * 22 Oct: `document_edit` replacing one section with ~2,700 words built every
 * block in ONE macrotask. `snapshotToBlock` is async, but only on microtasks,
 * so the browser never got a turn: no paint, no timers, no `message` events.
 * The board iframe is same-origin, so the PAGE froze with it — the bridge's
 * timer fired late and answered "board did not respond" for an edit that had
 * happened, the workspace heartbeat went quiet for a minute, and an agent told
 * to "try again" inserted the whole section a second time. A 3,200-word replace
 * measured as one 1.5 s block on a fast headless machine; a visible canvas on a
 * real laptop is several times that.
 *
 * So block creation runs in TIME SLICES and hands the event loop back between
 * them. Two things that used to be free with one synchronous run are kept on
 * purpose:
 *
 *  - ONE UNDO STEP. Yjs merges a transaction into the previous undo item only
 *    if it lands within `captureTimeout` (500 ms) of it. A slice boundary can
 *    exceed that, so the write holds the window open for its whole duration and
 *    closes the unit when it finishes (`oneUndoStep`).
 *  - ORDER, even if someone edits the note between slices. Each block goes in
 *    AFTER THE LAST ONE WE INSERTED, found by id — never at a precomputed index,
 *    which a keystroke above us would silently shift.
 */
import type { Store } from '@blocksuite/store';

/** How long one slice may hold the main thread. Under a frame and a half. */
export const SLICE_MS = 24;

/**
 * Give the browser a turn: paint, timers, `message` events, heartbeats.
 *
 * NOT `scheduler.yield()`. Its continuation is queued AHEAD of ordinary tasks,
 * so a write that yields with it still starves every setTimeout — the bridge's
 * own deadline, the workspace heartbeat. Measured in Chrome: a 3,200-word edit
 * "yielding" that way still showed one 1.9 s gap to a 20 ms interval timer. A
 * posted message is an ordinary task: timers and other messages queued before
 * it run first. (setTimeout(0) would too, but is clamped to 4 ms per hop.)
 */
let channel: MessageChannel | null = null;
const waiting: Array<() => void> = [];
export function yieldToEventLoop(): Promise<void> {
  if (typeof MessageChannel === 'undefined') return new Promise((resolve) => setTimeout(resolve, 0));
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => { waiting.shift()?.(); };
  }
  return new Promise((resolve) => {
    waiting.push(resolve);
    channel!.port2.postMessage(0);
  });
}

/** A clock that keeps working in tests (happy-dom) and in the browser. */
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * A slicer: call `maybeYield()` after each unit of work; it yields only once the
 * current slice has used its budget, so small writes never yield at all.
 */
export function slicer(budgetMs = SLICE_MS): { maybeYield(): Promise<void>; yields(): number } {
  let started = now();
  let count = 0;
  return {
    async maybeYield() {
      if (now() - started < budgetMs) return;
      count += 1;
      await yieldToEventLoop();
      started = now();
    },
    yields: () => count,
  };
}

type UndoManagerLike = { captureTimeout: number; stopCapturing(): void };

function undoManagerOf(store: Store): UndoManagerLike | null {
  try {
    const um = (store as unknown as { history?: { undoManager?: UndoManagerLike } }).history?.undoManager;
    return um && typeof um.captureTimeout === 'number' ? um : null;
  } catch {
    return null;
  }
}

/** Nesting depth per undo manager, so only the OUTERMOST write closes the unit. */
const depth = new WeakMap<object, number>();

/**
 * Everything `fn` writes — across any number of yields — is ONE Ctrl+Z.
 *
 * The caller (the RPC dispatcher) has already opened a fresh unit with
 * `captureSync()`; this keeps it open until `fn` settles, then closes it so the
 * user's next keystroke starts its own.
 */
export async function oneUndoStep<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  const um = undoManagerOf(store);
  if (!um) return fn();
  const level = depth.get(um) ?? 0;
  const before = um.captureTimeout;
  depth.set(um, level + 1);
  if (level === 0) um.captureTimeout = Number.MAX_SAFE_INTEGER;
  try {
    return await fn();
  } finally {
    depth.set(um, level);
    if (level === 0) {
      um.captureTimeout = before;
      try { um.stopCapturing(); } catch { /* never fail a write over undo */ }
    }
  }
}

interface SnapshotTransformer {
  snapshotToBlock(snapshot: any, store: Store, parent?: string, index?: number): Promise<{ id: string } | undefined>;
}

/**
 * Insert block snapshots under `parentId`, starting at `index`, in order, in
 * time slices. Returns the ids actually created (a snapshot BlockSuite rejects
 * is skipped, not counted — the caller must never delete by a guessed count).
 */
export async function insertBlocksCooperatively(
  transformer: SnapshotTransformer,
  store: Store,
  parentId: string,
  snapshots: any[],
  index: number,
  slice = slicer(),
): Promise<string[]> {
  const created: string[] = [];
  for (const snap of snapshots) {
    const parent: any = store.getBlock(parentId)?.model;
    if (!parent) throw new Error('That document is not on the board any more.');
    const kids: any[] = parent.children ?? [];
    let at: number;
    if (created.length) {
      const last = kids.findIndex((k) => k.id === created[created.length - 1]);
      at = last >= 0 ? last + 1 : kids.length;
    } else {
      at = Math.max(0, Math.min(index < 0 ? 0 : index, kids.length));
    }
    const model = await transformer.snapshotToBlock(snap, store, parentId, at);
    if (model?.id) created.push(model.id);
    await slice.maybeYield();
  }
  return created;
}

/** Delete blocks by id, in time slices. An id already gone is skipped. */
export async function deleteBlocksCooperatively(
  store: Store,
  ids: string[],
  slice = slicer(),
): Promise<number> {
  let n = 0;
  for (const id of ids) {
    const block: any = store.getBlock(id)?.model;
    if (block) {
      try { store.deleteBlock(block); n += 1; } catch { /* already gone */ }
    }
    await slice.maybeYield();
  }
  return n;
}
