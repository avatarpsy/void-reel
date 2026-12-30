import { describe, it, expect, beforeEach, vi } from "vitest";
import { ActionHistory } from "./action-history";
import type { Action } from "../types/actions";

/**
 * Tests the persistence layer that lets the studio-ai chat's
 * per-message rewind bookmarks survive a page reload. If
 * `serialize()` / `restore()` lose snapshots or stack indices, the
 * rewind feature breaks silently — the bookmark is still on the chat
 * doc but it points into an empty stack.
 */
describe("ActionHistory.serialize / restore", () => {
  let history: ActionHistory;

  beforeEach(() => {
    history = new ActionHistory();
  });

  function pushClipAction(id: string): void {
    const action: Action = {
      type: "clip/move",
      id,
      timestamp: Date.now(),
      params: { clipId: id, startTime: 5 },
    };
    const inverseAction: Action = {
      type: "clip/move",
      id: `inv-${id}`,
      timestamp: Date.now(),
      params: { clipId: id, startTime: 0 },
    };
    history.push(action, inverseAction);
  }

  it("round-trips an empty history", () => {
    const data = history.serialize();
    const fresh = new ActionHistory();
    fresh.restore(data);
    expect(fresh.canUndo()).toBe(false);
    expect(fresh.canRedo()).toBe(false);
    expect(fresh.getSnapshots()).toHaveLength(0);
  });

  it("preserves undoStack length so snapshot stackIndex bookmarks remain valid", () => {
    pushClipAction("a");
    pushClipAction("b");
    pushClipAction("c");
    const beforeLen = history.getUndoStackSize();
    const data = history.serialize();
    const fresh = new ActionHistory();
    fresh.restore(data);
    expect(fresh.getUndoStackSize()).toBe(beforeLen);
  });

  it("preserves snapshot stackIndex so chat rewind bookmarks resolve to the same point", () => {
    pushClipAction("a");
    const checkpoint = history.createSnapshot("agent-checkpoint-1");
    pushClipAction("b");
    pushClipAction("c");

    const data = history.serialize();
    const fresh = new ActionHistory();
    fresh.restore(data);

    const snaps = fresh.getSnapshots();
    expect(snaps).toHaveLength(1);
    expect(snaps[0].id).toBe(checkpoint.id);
    expect(snaps[0].stackIndex).toBe(checkpoint.stackIndex);
    expect(snaps[0].name).toBe("agent-checkpoint-1");
    // After restore the stack is at length 3; rewind walks 2 undos
    // back to index 1 (the snapshot point).
    expect(fresh.getUndoStackSize()).toBe(3);
  });

  it("preserves inverse actions so undo() works after a restore", () => {
    pushClipAction("a");
    pushClipAction("b");
    const data = history.serialize();
    const fresh = new ActionHistory();
    fresh.restore(data);
    const inverse = fresh.undo();
    expect(inverse).not.toBeNull();
    expect(inverse?.type).toBe("clip/move");
    expect((inverse?.params as { clipId: string }).clipId).toBe("b");
  });

  it("clears state when restore() receives a version mismatch", () => {
    pushClipAction("a");
    const checkpoint = history.createSnapshot("cp");
    history.restore({ version: 999, undoStack: [], redoStack: [], snapshots: [] });
    expect(history.getUndoStackSize()).toBe(0);
    expect(history.getSnapshots()).toHaveLength(0);
    void checkpoint; // referenced for clarity
  });

  it("clears state when restore() receives non-object junk (corrupt autosave)", () => {
    pushClipAction("a");
    history.restore(null);
    expect(history.getUndoStackSize()).toBe(0);
    history.restore(undefined);
    expect(history.getUndoStackSize()).toBe(0);
    history.restore("not-an-object" as unknown);
    expect(history.getUndoStackSize()).toBe(0);
  });

  it("survives a JSON round-trip (the actual persistence path)", () => {
    pushClipAction("a");
    pushClipAction("b");
    history.createSnapshot("turn-1");
    pushClipAction("c");

    const blob = JSON.stringify(history.serialize());
    const restored = new ActionHistory();
    restored.restore(JSON.parse(blob));

    expect(restored.getUndoStackSize()).toBe(3);
    expect(restored.getSnapshots()).toHaveLength(1);
    expect(restored.getSnapshots()[0].name).toBe("turn-1");
  });

  it("survives an entry whose action params contain non-serialisable values", () => {
    // Simulate a caller stuffing a DOM-ish object into params (the
    // serialize() path JSON-clones defensively so this shouldn't crash).
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    history.push(
      { type: "clip/move", id: "circ", timestamp: 0, params: { ref: circular } },
      null,
    );
    pushClipAction("ok");
    // Should not throw.
    const data = history.serialize();
    expect(data.undoStack).toHaveLength(2);
    // The bad entry's params get blanked but the entry stays so
    // stack-length bookkeeping survives.
    expect(data.undoStack[0].action.type).toBe("clip/move");
    expect(data.undoStack[1].action.params).toEqual({
      clipId: "ok",
      startTime: 5,
    });
  });
});

describe("one drag is one undo step", () => {
  const move = (h: ActionHistory, type = "track/volume") => {
    const action = { type, id: `${Math.random()}`, timestamp: 0, params: {} } as unknown as Action;
    h.push(action, action);
  };

  it("and two groups made in the same millisecond are two", () => {
    const h = new ActionHistory();
    for (const label of ["a", "b"]) { h.beginGroup(label); move(h); h.endGroup(); }
    expect(h.undoGroup()).toHaveLength(1);
  });

  it("however many moves it has and however slow it is", () => {
    vi.useFakeTimers();
    const h = new ActionHistory();
    const drag = (n: number, gap: number) => {
      h.setPointerHeld(true);
      for (let i = 0; i < n; i++) { move(h); vi.advanceTimersByTime(gap); }
      h.setPointerHeld(false);
      vi.advanceTimersByTime(1000);
    };
    drag(5, 20);
    drag(4, 700);
    move(h); vi.advanceTimersByTime(500); move(h);
    expect([1, 1, 4, 5, 0].map(() => h.undoGroup().length)).toEqual([1, 1, 4, 5, 0]);
    h.setPointerHeld(true);
    move(h); move(h, "clip/setVolume");
    h.setPointerHeld(false);
    expect(h.undoGroup()).toHaveLength(1);
    vi.useRealTimers();
  });
});
