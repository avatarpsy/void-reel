import { beforeEach, describe, expect, it } from "vitest";
import { GraphicsEngine, TitleEngine, getSpeedEngine, type Clip, type Project } from "@openreel/core";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { useEngineStore } from "./engine-store";
import { useProjectStore } from "./project-store";
import { retimeClip } from "../services/retime";

const clipOf = (id: string, startTime: number): Clip => ({
  id, mediaId: "m", trackId: "t", startTime, duration: 4, inPoint: 2, outPoint: 6, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const st = () => useProjectStore.getState();
const clips = () => st().project.timeline.tracks.flatMap((t) => t.clips);
const wheels = (id: string) => (st().getColorGrading(id) as { colorWheels?: { gain: number } }).colorWheels?.gain;
const pause = (ms = 450) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  const titles = new TitleEngine(), graphics = new GraphicsEngine();
  useEngineStore.setState({
    titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics,
  } as never);
  getSpeedEngine().clear();
  Object.assign(getEffectsBridge(), { initialized: true, clipColorGrading: new Map(), clipEffects: new Map() });
  st().createNewProject();
  const p = st().project;
  const track = { locked: false, hidden: false, muted: false, solo: false, transitions: [] };
  useProjectStore.setState({
    clipUndoStack: [], clipRedoStack: [], clipboard: [], copiedEffects: null,
    project: {
      ...p,
      mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 10, channels: 2 } }] },
      timeline: { ...p.timeline, markers: [], tracks: [
        { ...track, id: "words", type: "text", name: "Text", clips: [] },
        { ...track, id: "g", type: "graphics", name: "Graphics", clips: [] },
        { ...track, id: "t", type: "video", name: "Video 1", clips: [clipOf("a", 0), clipOf("b", 4)] },
      ] },
    } as unknown as Project,
  });
});

describe("panel edits undo", () => {
  it("an old edit of a title that was deleted since does not bring it back", async () => {
    // As saved before a title's delete was a step of its own.
    const state = { id: "gone", trackId: "words", text: "Old", startTime: 0, duration: 1 };
    const step = (id: string) => ({ id, type: "clip/applyState", timestamp: 1, params: { label: "Apply caption-style", textClips: [{ clipId: "gone", state }] } }) as never;
    st().actionHistory.push(step("s"), step("s-inv"));
    await st().undo();
    await st().redo();
    expect(useEngineStore.getState().getTitleEngine()!.getAllTextClips()).toEqual([]);
    expect(st().project.textClips ?? []).toEqual([]);
  });

  it("one drag is one step, and the next edit is another", async () => {
    for (let x = 1; x <= 30; x++) st().updateClipTransform("a", { position: { x, y: 0 } });
    expect(st().actionHistory.getUndoStackSize()).toBe(1);
    await pause();
    st().updateClipTransform("a", { opacity: 0.5 });
    await st().undo();
    expect(clips()[0].transform).toMatchObject({ position: { x: 30 }, opacity: 1 });
    await st().undo();
    expect(clips()[0].transform.position.x).toBe(0);
    await st().redo();
    expect(clips()[0].transform.position.x).toBe(30);
  });

  it("a sound effect is one step, and a slow drag of its slider another", async () => {
    const wet = () => clips()[0].audioEffects[0]?.params.wetLevel;
    st().addAudioEffect("a", { id: "r", type: "reverb", enabled: true, params: { wetLevel: 0.1, v: 2 } });
    expect(st().actionHistory.getUndoStackSize()).toBe(1);
    await pause();
    st().actionHistory.setPointerHeld(true);
    for (const wetLevel of [0.2, 0.3, 0.4]) { st().updateAudioEffect("a", "r", { wetLevel }); await pause(); }
    st().actionHistory.setPointerHeld(false);
    await st().undo();
    expect(wet()).toBe(0.1);
    await st().redo();
    expect(wet()).toBe(0.4);
    await st().undo();
    await st().undo();
    expect(clips()[0].audioEffects).toEqual([]);
  });

  it("a mark made during a drag still brings back that moment", async () => {
    st().updateClipTransform("a", { position: { x: 5, y: 0 } });
    const mark = st().createSnapshot("mark");
    st().updateClipTransform("a", { position: { x: 9, y: 0 } });
    expect((await st().restoreToSnapshot(mark.id)).success).toBe(true);
    expect(clips()[0].transform.position.x).toBe(5);
  });

  it("a deleted title or shape comes back whole, and goes again on redo", async () => {
    const title = st().createTextClip("words", 1, "Hello", 2)!;
    const shape = st().createShapeClip("g", 0, "rectangle", 3)!;
    await pause(5);
    st().updateTextStyle(title.id, { fontSize: 99 });
    st().updateShapeStyle(shape.id, { cornerRadius: 12 });
    await pause();
    st().deleteTextClip(title.id);
    st().deleteShapeClip(shape.id);
    expect(st().getTextClip(title.id)).toBeUndefined();
    while (!st().getTextClip(title.id) || !st().getShapeClip(shape.id)) expect((await st().undo()).success).toBe(true);
    expect(st().getTextClip(title.id)!.style.fontSize).toBe(99);
    expect(st().project.textClips).toHaveLength(1);
    expect(st().getShapeClip(shape.id)!.style.cornerRadius).toBe(12);
    while (st().canRedo()) await st().redo();
    expect(st().getTextClip(title.id)).toBeUndefined();
    expect(st().getShapeClip(shape.id)).toBeUndefined();
  });

  it("markers and sequence names", async () => {
    st().addMarker(2, "Here");
    const [m] = st().getMarkers();
    st().updateMarker(m.id, { label: "There" });
    await pause(150);
    st().removeMarker(m.id);
    await st().undo();
    expect(st().getMarkers()[0].label).toBe("There");
    const id = st().nestClipsAsSequence(["a", "b"], "One")!;
    await pause(150);
    st().renameSequence(id, "Two");
    await st().undo();
    expect(st().project.compoundClips![0].name).toBe("One");
  });
});

describe("copy, cut and paste", () => {
  it("keeps speed and grade after a cut, finds a video track with room, and undoes in one step", async () => {
    retimeClip({ clipId: "a", speed: 2 });
    st().updateColorGrading("a", { colorWheels: { gain: 1.4 } as never });
    st().copyClips(["a"]);
    await st().removeClip("a");
    getSpeedEngine().removeClip("a");
    getEffectsBridge().clearEffects("a");
    const tracks = st().project.timeline.tracks.length;
    expect((await st().pasteClips("words", 5))[0].success).toBe(true);
    const copy = clips().find((c) => c.id !== "b")!;
    expect(copy.trackId).not.toBe("words");
    expect(st().project.timeline.tracks.find((t) => t.id === copy.trackId)!.type).toBe("video");
    expect([copy.startTime, copy.duration, wheels(copy.id), getSpeedEngine().getClipSpeed(copy.id)]).toEqual([5, 2, 1.4, 2]);
    await st().undo();
    expect(clips()).toHaveLength(1);
    expect(st().project.timeline.tracks).toHaveLength(tracks);
  });

  it("paste effects carries a grade alone, as one step", async () => {
    st().updateColorGrading("a", { colorWheels: { gain: 1.4 } as never });
    st().copyEffects("a");
    await pause(150);
    expect((await st().pasteEffects("b")).success).toBe(true);
    expect(wheels("b")).toBe(1.4);
    await st().undo();
    expect(wheels("b") ?? 1).toBe(1);
  });

  it("titles and graphics copy and duplicate too", async () => {
    const title = st().createTextClip("words", 1, "Hello", 2)!;
    const shape = st().createShapeClip("g", 0, "rectangle", 3)!;
    await pause(5);
    for (const id of [title.id, shape.id]) expect((await st().duplicateClip(id)).success).toBe(true);
    st().copyClips([title.id, shape.id]);
    for (const r of await st().pasteClips("words", 6)) expect(r.success).toBe(true);
    expect(st().getAllTextClips().map((t) => [t.text, t.startTime])).toEqual([["Hello", 1], ["Hello", 1], ["Hello", 7]]);
    const shapes = () => useEngineStore.getState().getGraphicsEngine()!.getAllShapeClips();
    expect(shapes().map((s) => s.startTime)).toEqual([0, 0, 6]);
    for (let i = 0; i < 3; i++) await st().undo();
    expect([st().getAllTextClips().length, shapes().length]).toEqual([1, 1]);
  });

  it("moves a sticker, keeping what was not named", async () => {
    const s = st().createStickerClip({
      id: "s", trackId: "g", startTime: 0, duration: 2, type: "sticker", imageUrl: "", keyframes: [],
      transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 2, y: 2 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
    } as never)!;
    expect(st().updateClipTransform(s.id, { position: { x: 0.2, y: 0.3 } } as never)).toBe(true);
    const now = () => useEngineStore.getState().getGraphicsEngine()!.getStickerClip(s.id)!.transform;
    expect([now().position, now().scale]).toEqual([{ x: 0.2, y: 0.3 }, s.transform.scale]);
  });
});
