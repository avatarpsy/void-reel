import { beforeEach, describe, expect, it } from "vitest";
import { TitleEngine, GraphicsEngine, getSpeedEngine, type Clip, type Project } from "@openreel/core";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { getSurface, resolveTargetClips } from "../agent/inspector-surfaces";
import { validateSurfaceConfig } from "../agent/inspector-surfaces/validate-config";
import { useEngineStore } from "../stores/engine-store";
import { projectSnapshotForSave, useProjectStore } from "../stores/project-store";
import { asUndoStep } from "./clip-engine-state";
import { backgroundRemovalOf, setBackgroundRemoval } from "./background-removal";
import { greenScreenOf, masksOf, setGreenScreen, toClipFrame, updateMask } from "./picture-tools";

const st = () => useProjectStore.getState();
const clipOf = (id: string, startTime: number): Clip => ({
  id, mediaId: "m", trackId: "t", startTime, duration: 4, inPoint: 2, outPoint: 6, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
async function mask(config: unknown, id = "a") {
  const s = getSurface("mask")!;
  const bad = validateSurfaceConfig(s, config);
  if (bad) return { ok: false, error: bad, note: "" };
  return s.apply(resolveTargetClips(st().project, s, { clipIds: [id] })[0], config, { project: st().project, store: st() as never });
}
const read = (id = "a") => {
  const s = getSurface("mask")!;
  return s.read!(resolveTargetClips(st().project, s, { clipIds: [id] })[0], { project: st().project, store: st() as never }) as any[] | null;
};

beforeEach(() => {
  const titles = new TitleEngine(), graphics = new GraphicsEngine();
  useEngineStore.setState({ titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics } as never);
  getSpeedEngine().clear();
  Object.assign(getEffectsBridge(), { initialized: true, clipColorGrading: new Map(), clipEffects: new Map() });
  st().createNewProject();
  const p = st().project;
  useProjectStore.setState({
    clipUndoStack: [],
    project: {
      ...p, settings: { ...p.settings, width: 1920, height: 1080 },
      mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 10, width: 1080, height: 1920 } }] },
      timeline: { ...p.timeline, duration: 8, tracks: [{ id: "t", type: "video", name: "Video 1", locked: false, hidden: false, muted: false, solo: false, transitions: [], clips: [clipOf("a", 0), clipOf("b", 4)] }] },
    } as unknown as Project,
  });
});

describe("masks", () => {
  it("adds, changes, repeats and removes one", async () => {
    const box = { shape: "ellipse", x: 0.3, y: 0.4, width: 0.2, height: 0.3, feather: 0.05 };
    expect((await mask(box)).ok).toBe(true);
    expect(read()![0]).toMatchObject({ ...box, inverted: false, opacity: 1 });
    expect((await mask(box)).note).toMatch(/already has this mask/);
    expect((await mask({ op: "update", inverted: true })).ok).toBe(true);
    expect(read()).toHaveLength(1);
    expect(read()![0]).toMatchObject({ ...box, inverted: true });
    expect((await mask({ op: "remove" })).ok).toBe(true);
    expect(read()).toBeNull();
  });

  it("shifts and scales the whole path of a moving mask when it is given a new place", async () => {
    await mask({ shape: "ellipse", width: 0.2, height: 0.2, path: [{ time: 0, x: 0.2, y: 0.5 }, { time: 2, x: 0.6, y: 0.5, width: 0.4 }] });
    // The agent's place is where the path starts.
    expect((await mask({ op: "update", x: 0.3, width: 0.1 })).ok).toBe(true);
    let path = read()![0].path;
    expect(path.map((p: any) => [p.time, p.x, p.width].map((v) => +v.toFixed(3)))).toEqual([[0, 0.3, 0.1], [2, 0.7, 0.2]]);
    // The panel's is where it is at the playhead.
    const m = masksOf("a")[0];
    updateMask("a", m.id, { y: 0.8 }, m.motion![1].t);
    path = read()![0].path;
    expect(path.map((p: any) => +p.y.toFixed(3))).toEqual([0.8, 0.8]);
    expect(path[1].x).toBeCloseTo(0.7);
  });

  it("makes one undo step of a drag", async () => {
    await mask({ shape: "ellipse" });
    const depth = () => st().actionHistory.serialize().undoStack.length;
    const [m] = masksOf("a"), before = depth();
    await new Promise((r) => setTimeout(r, 600)); // later than the history joins steps
    for (const x of [0.4, 0.3, 0.2]) asUndoStep("a", "Change mask", () => updateMask("a", m.id, { x }));
    expect(depth()).toBe(before + 1);
    await st().undo();
    expect(masksOf("a")[0].x).toBe(0.5);
  });

  it("reads a polygon back as the corners it was given", async () => {
    const points = [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.3, y: 0.8 }];
    await mask({ points });
    read()![0].points.forEach((p: any, i: number) => { expect(p.x).toBeCloseTo(points[i].x); expect(p.y).toBeCloseTo(points[i].y); });
  });

  it("keeps a path on the picture: split and speed do not move it", async () => {
    await mask({ width: 0.2, height: 0.2, path: [{ time: 0, x: 0.2 }, { time: 4, x: 0.8 }] });
    expect(masksOf("a")[0].motion!.map((m) => m.t)).toEqual([2, 6]);
    await st().splitClip("a", 1);
    const right = st().project.timeline.tracks[0].clips.find((c) => c.startTime === 1)!;
    expect(masksOf(right.id)[0].motion!.map((m) => m.t)).toEqual([2, 6]);
  });

  it("names the field and what is allowed", async () => {
    expect((await mask({ feather: 3 })).error).toMatch(/feather/);
    expect((await mask({ shape: "polygon" })).error).toMatch(/points/);
    expect((await mask({ path: [{ time: 9 }] })).error).toMatch(/4\.00s long/);
    expect((await mask({ op: "remove", maskId: "x" })).error).toMatch(/There are: none/);
  });

  it("is in the saved project", async () => {
    await mask({ shape: "ellipse" });
    expect(JSON.stringify(projectSnapshotForSave())).toContain('"ellipse"');
  });
});

describe("green screen", () => {
  it("turns off without losing its settings, and undoes as one step", async () => {
    asUndoStep("a", "Green screen", () => setGreenScreen("a", { enabled: true, tolerance: 0.6 }));
    setGreenScreen("a", { enabled: false });
    expect(greenScreenOf("a")).toMatchObject({ enabled: false, tolerance: 0.6, keyColor: { r: 0, g: 1, b: 0 } });
    await st().undo();
    expect(greenScreenOf("a")).toBeNull();
  });
});

describe("pointing at the picture", () => {
  it("lands on the portrait clip inside a landscape frame", () => {
    const at = (x: number, y: number) => toClipFrame(st().getClip("a")!, { x, y }, 1920, 1080);
    expect(at(0.5, 0.5)).toEqual({ x: 0.5, y: 0.5 });
    // 607.5 px wide in the middle of 1920: its left edge is at 656.25.
    expect(at(656.25 / 1920, 0).x).toBeCloseTo(0);
    expect(at(656.25 / 1920, 0).y).toBeCloseTo(0);
  });
});

describe("background removal", () => {
  const box = (x: number, y: number) => ({ x, y, width: 0.2, height: 0.3 });

  it("says what is kept and where a hole is, until an area kept by hand covers it", async () => {
    const cutout = { of: "m", from: 2, to: 6, kept: 0.3, jumps: [], empty: [], masks: "[]", seen: [
      { time: 1, parts: [box(0.1, 0.1)], holes: [] },
      { time: 2, parts: [box(0.3, 0.5), box(0.7, 0.5)], holes: [box(0.3, 0.5)] },
      { time: 3, parts: [box(0.3, 0.5), box(0.7, 0.5)], holes: [box(0.3, 0.5)] },
      { time: 4, parts: [box(0.3, 0.5)], holes: [] },
    ] };
    useProjectStore.setState((s) => ({ project: { ...s.project, mediaLibrary: { items: [...s.project.mediaLibrary.items, { id: "matte", name: "c", type: "video", metadata: { cutout } } as never] } } }));
    st().addVideoEffect("a", "cutout", { matteId: "matte" });

    const found = backgroundRemovalOf("a")!;
    expect(found.parts).toMatch(/^at 0\.0 s 2 separate parts at x 0\.30, .*; at 2\.0 s one part/);
    expect(found.notes).toEqual([expect.stringMatching(/closed hole .* x 0\.30, y 0\.50, .* Seen at 0\.0 s, 1\.0 s/)]);
    expect(found.advice).toBe("Check 0.0 s and 1.0 s: there is a see-through gap inside the person or product. If it should be solid, put a mask on it and turn on Keep area.");

    expect((await mask({ keep: true, inverted: true, width: 0.3 })).error).toMatch(/^keep: not together/);
    expect((await mask({ keep: true, x: 0.3, width: 0.3, height: 0.4 })).ok).toBe(true);
    // Neither the hole nor "run it again": the matte does not depend on this mask.
    expect(backgroundRemovalOf("a")).toMatchObject({ notes: [], advice: "", again: false });
    expect((await mask({ op: "update", inverted: true })).ok).toBe(true);
    expect(masksOf("a")[0]).toMatchObject({ inverted: true, keep: false });
    expect(backgroundRemovalOf("a")).toMatchObject({ notes: expect.arrayContaining([expect.stringMatching(/masks changed/)]), again: true, advice: "The masks changed after the background was removed. Run it again." });
  });

  it("puts the subject in front of titles in one undo step, and reads it back", async () => {
    const cutout = { of: "m", from: 2, to: 6, kept: 0.3, jumps: [], empty: [], masks: "[]" };
    useProjectStore.setState((s) => ({ project: { ...s.project, mediaLibrary: { items: [...s.project.mediaLibrary.items, { id: "matte", name: "c", type: "video", metadata: { cutout } } as never] } } }));
    const s = getSurface("background-removal")!;
    const target = resolveTargetClips(st().project, s, { clipIds: ["a"] })[0], ctx = { project: st().project, store: st() as never };
    // The matte is there already, so nothing has to run.
    expect((await s.apply(target, { inFront: true }, ctx)).ok).toBe(true);
    expect(s.read!(target, ctx)).toMatchObject({ on: true, inFront: true, background: "original" });
    await s.apply(target, { background: "blur" }, ctx);
    await new Promise((r) => setTimeout(r, 600));
    asUndoStep("a", "Background removal", () => setBackgroundRemoval("a", { inFront: false }));
    expect(s.read!(target, ctx)).toMatchObject({ inFront: false, background: "blur" });
    await st().undo();
    expect(s.read!(target, ctx)).toMatchObject({ inFront: true, background: "blur" });
    expect((await s.apply(target, { frontOfTrackId: "nope" }, ctx)).error).toMatch(/^frontOfTrackId: no text or graphics track "nope"/);
  });
});
