import { beforeEach, describe, expect, it } from "vitest";
import { GraphicsEngine, TitleEngine, type Clip, type Project } from "@openreel/core";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { addPathPoint, movePathHandle, readMotionPath, switchPath } from "../../services/motion-path";
import { getSurface, resolveTargetClips } from "./index";

const st = () => useProjectStore.getState();
const target = (name: string, id: string) =>
  resolveTargetClips(st().project, getSurface(name)!, getSurface(name)!.appliesTo.includes("project") ? {} : { clipIds: [id] })[0];
const ctx = () => ({ project: st().project, store: st() as never });
const run = async (name: string, config: unknown, id = "") => getSurface(name)!.apply(target(name, id), config, ctx());
const read = (name: string, id = "") => getSurface(name)!.read!(target(name, id), ctx()) as any;
const picture = (id: string, startTime: number): Clip => ({
  id, mediaId: id, trackId: "t", startTime, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, volume: 1, keyframes: [],
});
let title = "", shape = "";

beforeEach(async () => {
  const titles = new TitleEngine(), graphics = new GraphicsEngine();
  useEngineStore.setState({ titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics } as never);
  st().createNewProject();
  const p = st().project;
  const media = (id: string, type: string, width: number, height: number) => ({ id, name: id, type, metadata: { duration: 9, width, height } });
  const row = (id: string, type: string, clips: Clip[]) => ({ id, type, name: id, locked: false, hidden: false, muted: false, solo: false, transitions: [], clips });
  useProjectStore.setState({ project: {
    ...p, settings: { ...p.settings, width: 1920, height: 1080 },
    mediaLibrary: { items: [media("film", "video", 1920, 1080), media("still", "image", 200, 200)] },
    timeline: { ...p.timeline, duration: 8, tracks: [row("w", "text", []), row("t", "video", [picture("film", 0)]), row("i", "image", [{ ...picture("still", 0), trackId: "i" }])] },
  } as unknown as Project });
  title = st().createTextClip("w", 0, "HELLO", 4, { fontSize: 100 })!.id;
  await run("graphics", { op: "add", shape: "circle", duration: 4 });
  shape = read("graphics")[0].clipId;
});

describe("one way to say where a clip goes", () => {
  it("transform takes and reads pixels from the middle for every kind", async () => {
    for (const id of [title, shape, "film", "still"]) {
      expect(await run("transform", { position: { x: 480, y: -270 } }, id)).toMatchObject({ ok: true });
      expect(read("transform", id).position, id).toEqual({ x: 480, y: -270 });
      expect((await run("transform", read("transform", id), id)).ok).toBe(true);
      expect(read("transform", id).position, id).toEqual({ x: 480, y: -270 });
    }
    expect(st().getTextClip(title)!.transform.position).toEqual({ x: 0.75, y: 0.25 });
    expect(st().getClip("film")!.transform.position).toEqual({ x: 480, y: -270 });
    expect(read("graphics")[0].position).toEqual({ x: 480, y: -270 });
  });

  it("one side alone leaves the other", async () => {
    await run("transform", { position: { y: 270 } }, title);
    await run("graphics", { op: "update", clipId: shape, position: { x: -480 } });
    expect(st().getTextClip(title)!.transform.position.y).toBe(0.75);
    expect(read("transform", title).position.x).toBe(0);
    expect(read("graphics")[0].position).toEqual({ x: -480, y: 0 });
  });

  it("keyframes do the same, in the short and in the raw form", async () => {
    for (const id of [title, "film"]) {
      const said = [{ time: 0, x: -480, y: 0, easing: "linear" }, { time: 2, x: 480, y: 270, easing: "linear" }];
      expect(await run("keyframes", { position: said }, id)).toMatchObject({ ok: true });
      expect(read("keyframes", id).position).toEqual(said);
      expect((await run("keyframes", { keyframes: [{ id: "k", time: 1, property: "position.x", value: 480 }] }, id)).ok).toBe(true);
      expect(read("keyframes", id).position).toEqual([{ time: 1, x: 480, easing: "linear" }]);
    }
    expect(st().getTextClip(title)!.keyframes[0].value).toBe(0.75);
  });

  it("points already on a title stay as they are saved", async () => {
    st().updateTextClipKeyframes(title, [{ id: "s", time: 0, property: "position.y", value: 0.123456789, easing: "linear" }]);
    await run("keyframes", { opacity: [{ time: 0, value: 0.5 }] }, title);
    expect(st().getTextClip(title)!.keyframes.find((k) => k.id === "s")!.value).toBe(0.123456789);
  });

  it("refuses a place where nothing of the clip shows", async () => {
    for (const [id, x] of [[title, 1900], [shape, 1100], ["film", 1930], ["still", -1510]] as const) {
      const r = await run("transform", { position: { x } }, id);
      expect(r.ok, id).toBe(false);
      expect(r.error).toMatch(/position.*off the frame.*1920x1080/);
    }
    expect(st().getClip("film")!.transform.position.x).toBe(0);
    expect((await run("graphics", { op: "add", shape: "circle", position: { y: 900 } })).error).toMatch(/off the frame/);
    expect(read("graphics")).toHaveLength(1);
  });

  it("lets a clip come in from outside and leave, but not vanish on the way or stay out", async () => {
    const at = (...xs: number[]) => ({ position: xs.map((x, i) => ({ time: i, x, y: 0 })) });
    for (const id of [title, "film"]) {
      expect((await run("keyframes", at(-2500, 0), id)).ok).toBe(true);
      expect((await run("keyframes", at(0, 0, 2500), id)).ok).toBe(true);
      expect((await run("keyframes", at(-2500, 2500), id)).ok).toBe(true);
      expect((await run("keyframes", at(0, 2500, 0), id)).error).toMatch(/off the frame/);
      expect((await run("keyframes", at(2500), id)).error).toMatch(/off the frame/);
      expect((await run("keyframes", at(2500, 2600), id)).error).toMatch(/off the frame/);
    }
  });
});

describe("motion path", () => {
  const position = [{ time: 0, x: -300, y: 200, easing: "linear" }, { time: 1, x: 0, y: -200, easing: "linear" }, { time: 2, x: 300, y: 200, easing: "linear" }];
  for (const [kind, id] of [["footage", () => "film"], ["a title", () => title], ["a shape", () => shape]] as const) {
    it(`curves ${kind}, says it back in the same words, and the panel sees the same path`, async () => {
      const given = { position, path: "smooth", followPath: true };
      expect(await run("keyframes", given, id())).toMatchObject({ ok: true });
      expect(read("keyframes", id())).toMatchObject(given);
      const seen = readMotionPath(id())!;
      expect(seen.line).toBe("smooth");
      expect(seen.points.map((p) => [Math.round(p.x), Math.round(p.y)])).toEqual(position.map((p) => [p.x, p.y]));

      movePathHandle(id(), 1, "out", { x: 90, y: -260 });
      const own = read("keyframes", id());
      expect(own.path).toBeUndefined();
      expect(own.position[1].out.x).toBeCloseTo(90, 1);
      expect(own.position[1].out.y).toBeCloseTo(-60, 1);
      expect(await run("keyframes", { position: own.position }, id())).toMatchObject({ ok: true });
      expect(read("keyframes", id()).position[1].out.y).toBeCloseTo(-60, 1);

      expect(await run("keyframes", { path: "straight", followPath: false }, id())).toMatchObject({ ok: true });
      expect(readMotionPath(id())!.line).toBe("straight");
      expect(read("keyframes", id()).followPath).toBeUndefined();
    });
  }

  it("says what is missing", async () => {
    expect((await run("keyframes", { path: "smooth" }, "film")).error).toContain("at least two position points");
    expect((await run("keyframes", { followPath: true }, "film")).error).toContain("does not move");
  });

  it("goes off and on again as it was, and grows by a point", async () => {
    await run("keyframes", { position, path: "smooth" }, "film");
    const before = JSON.stringify(readMotionPath("film")!.points);
    switchPath("film", false);
    expect(readMotionPath("film")!.points).toEqual([]);
    switchPath("film", true);
    expect(JSON.stringify(readMotionPath("film")!.points)).toBe(before);
    addPathPoint("film");
    expect(readMotionPath("film")!.points.map((p) => p.time)).toEqual([0, 1, 2, 2.8]);
    expect(readMotionPath("film")!.line).toBe("smooth");
  });
});

describe("tilting in 3D", () => {
  for (const [kind, id] of [["footage", () => "film"], ["a title", () => title], ["a shape", () => shape]] as const) {
    it(`tilts ${kind}, one side at a time, and the read can be handed straight back`, async () => {
      expect(await run("transform", { rotate3d: { y: 40 }, perspective: 600 }, id())).toMatchObject({ ok: true });
      expect(await run("transform", { rotate3d: { x: -10 } }, id())).toMatchObject({ ok: true });
      const now = read("transform", id());
      expect(now).toMatchObject({ rotate3d: { x: -10, y: 40, z: 0 }, perspective: 600 });
      expect(await run("transform", now, id())).toMatchObject({ ok: true });
      expect(read("transform", id())).toEqual(now);
    });
  }
});

it("a title's move, tilt and look are in the project's own copy too, which undo reads", async () => {
  await run("transform", { position: { x: 60, y: 0 } }, title);
  await run("transform", { rotate3d: { x: 20 } }, title);
  await run("blending", { blendMode: "screen" }, title);
  const kept = st().project.textClips!.find((c) => c.id === title)!;
  expect(kept).toEqual(st().getTextClip(title));
  expect(kept.transform.rotate3d).toEqual({ x: 20, y: 0, z: 0 });
});

it("a title saved with a tilt keeps its look until the tilt itself is changed", async () => {
  const saved = { ...st().getTextClip(title)!.transform, rotate3d: { x: 0, y: 45, z: 0 }, perspective: 800 };
  useEngineStore.getState().getTitleEngine()!.updateTextClip(title, { transform: saved });
  await run("transform", { position: { x: 40, y: 0 }, rotate3d: { y: 45 } }, title);
  expect(st().getTextClip(title)!.transform.depth).toBeUndefined();
  st().updateClipRotate3D(title, { x: 0, y: 30, z: 0 });
  expect(st().getTextClip(title)!.transform.depth).toBe(true);
});
