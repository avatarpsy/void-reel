import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { TitleEngine, getSpeedEngine, type Clip, type Project, type Track } from "@openreel/core";
import { useProjectStore } from "./project-store";
import { useEngineStore } from "./engine-store";

/**
 * "Undo the whole request." Captions record on their own stack, and restore
 * only counted the main one: a request that added captions undid nothing and
 * still answered ok (30 Dec 2026).
 */
const clip = (): Clip => ({
  id: "v1", mediaId: "m", trackId: "t", startTime: 0, duration: 10, inPoint: 0, outPoint: 10,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const track = (): Track => ({ id: "t", type: "video", name: "t", clips: [clip()], transitions: [], locked: false, hidden: false, muted: false, solo: false });

const st = () => useProjectStore.getState();
const engine = () => useEngineStore.getState().getTitleEngine()!;
const caption = (text: string, startTime: number) =>
  st().addSubtitle({ id: text, text, startTime, endTime: startTime + 1 } as never);
const trim = () => st().trimClip("v1", 0, 5);
const film = () => JSON.stringify({
  tracks: st().project.timeline.tracks,
  text: engine().getAllTextClips(),
  mirror: st().project.textClips ?? [],
});

describe("restore to a mark", () => {
  beforeEach(() => {
    const te = new TitleEngine();
    useEngineStore.setState({ titleEngine: te, getTitleEngine: () => te } as never);
    getSpeedEngine().clear();
    st().createNewProject();
    const p = st().project;
    useProjectStore.setState({ project: { ...p, textClips: [], timeline: { ...p.timeline, tracks: [track()], duration: 10 } } as Project });
  });

  it("takes back a trim and two captions, and the captions track they made", async () => {
    const before = film();
    const mark = st().createSnapshot("request");
    await trim();
    await caption("one", 0);
    await caption("two", 1);
    expect(engine().getAllTextClips()).toHaveLength(2);
    expect(await st().restoreToSnapshot(mark.id)).toMatchObject({ success: true, undone: 3 });
    expect(film()).toBe(before);
  });

  it("takes back a request that only added captions", async () => {
    const before = film();
    const mark = st().createSnapshot("request");
    await caption("one", 0);
    await caption("two", 1);
    expect(await st().restoreToSnapshot(mark.id)).toMatchObject({ success: true, undone: 2 });
    expect(film()).toBe(before);
  });

  it("keeps what was there before the mark, whatever the order after it", async () => {
    await caption("old", 0);
    const old = engine().getAllTextClips()[0].id;
    const before = film();
    const mark = st().createSnapshot("request");
    await caption("new", 2);
    await st().updateTextClip(old, { startTime: 4 });
    await trim();
    await st().removeTextClip(old);
    expect((await st().restoreToSnapshot(mark.id)).success).toBe(true);
    expect(film()).toBe(before);
  });

  it("does so when all of it happened in one millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await caption("old", 0);
    const old = engine().getAllTextClips()[0].id;
    const before = film();
    const mark = st().createSnapshot("request");
    await st().addTrack("audio");
    await caption("new", 2);
    await st().updateTextClip(old, { startTime: 4 });
    await trim();
    await st().removeTextClip(old);
    expect((await st().restoreToSnapshot(mark.id)).success).toBe(true);
    expect(film()).toBe(before);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("does not take back a text track made before the mark", async () => {
    await st().addTrack("text");
    const id = st().project.timeline.tracks.find((t) => t.type === "text")!.id;
    const mark = st().createSnapshot("request");
    st().createTextClip(id, 0, "hello", 1);
    await st().restoreToSnapshot(mark.id);
    expect(engine().getAllTextClips()).toHaveLength(0);
    expect(st().project.timeline.tracks.some((t) => t.id === id)).toBe(true);
  });

  it("goes on past a caption that was already deleted", async () => {
    const before = film();
    const mark = st().createSnapshot("request");
    await trim();
    await caption("one", 0);
    st().deleteTextClip(engine().getAllTextClips()[0].id);
    expect((await st().restoreToSnapshot(mark.id)).success).toBe(true);
    expect(JSON.parse(film()).text).toEqual([]);
    expect(st().getClip("v1")!.duration).toBe(JSON.parse(before).tracks[0].clips[0].duration);
  });

  it("redo brings a caption back with the same id, place and words", async () => {
    await caption("one", 0);
    const id = engine().getAllTextClips()[0].id;
    await st().updateTextClip(id, { startTime: 3 });
    const after = film();
    await st().undo();
    await st().undo();
    expect(engine().getAllTextClips()).toHaveLength(0);
    await st().redo();
    await st().redo();
    expect(film()).toBe(after);
  });

  it("still works after the history is saved and read back", async () => {
    const before = film();
    const mark = st().createSnapshot("request");
    await caption("one", 0);
    await trim();
    const saved = st().serializeHistory();
    const p = st().project;
    st().loadProject(JSON.parse(JSON.stringify(p)));
    st().restoreHistory(saved);
    expect((await st().restoreToSnapshot(mark.id)).success).toBe(true);
    expect(JSON.parse(film()).text).toEqual(JSON.parse(before).text);
    expect(st().getClip("v1")!.duration).toBe(10);
  });

  describe("a mark it cannot trust is refused and nothing changes", () => {
    const refused = async (id: string, why: RegExp) => {
      const before = film();
      const r = await st().restoreToSnapshot(id);
      expect(r.success).toBe(false);
      expect(r.error?.message).toMatch(why);
      expect(film()).toBe(before);
    };

    it("unknown, after the project was reloaded", async () => {
      const mark = st().createSnapshot("request");
      await trim();
      await caption("one", 0);
      st().loadProject(JSON.parse(JSON.stringify(st().project)));
      await trim();
      await refused(mark.id, /MARK_GONE/);
    });

    it("outdated: undone past it, then edited again to the same depth", async () => {
      await trim();
      const mark = st().createSnapshot("request");
      await st().undo();
      await st().moveClip("v1", 3);
      await refused(mark.id, /MARK_GONE/);
    });

    it("outdated the same way on the caption stack", async () => {
      await caption("one", 0);
      const mark = st().createSnapshot("request");
      await st().undo();
      await caption("other", 2);
      await refused(mark.id, /MARK_GONE/);
    });

    it("made by an older editor that did not count captions", async () => {
      const mark = st().actionHistory.createSnapshot("old");
      await caption("one", 0);
      await refused(mark.id, /MARK_TOO_OLD/);
    });

    it("an edit after it cannot be undone", async () => {
      const mark = st().createSnapshot("request");
      await trim();
      st().actionHistory.push({ type: "project/create", id: "x", timestamp: Date.now(), params: {} } as never, null);
      await refused(mark.id, /CANNOT_UNDO/);
    });
  });

  it("two marks in one millisecond are different marks", () => {
    expect(st().createSnapshot("a").id).not.toBe(st().createSnapshot("b").id);
  });
});
