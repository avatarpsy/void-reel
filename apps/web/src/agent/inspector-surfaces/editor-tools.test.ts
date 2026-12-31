import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as offsets from "../../services/sound-offset";
import { GraphicsEngine, TitleEngine, getSpeedEngine, type Clip, type Project } from "@openreel/core";
import { getEffectsBridge } from "../../bridges/effects-bridge";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { watchCreations } from "../../services/clip-engine-state";
import { getSurface, resolveTargetClips } from "./index";
import { validateSurfaceConfig } from "./validate-config";

const clipOf = (id: string, startTime: number): Clip => ({
  id, mediaId: "m", trackId: "t", startTime, duration: 4, inPoint: 2, outPoint: 6, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
/** Bursts of noise with gaps, like speech; another seed is another speaker. */
function talk(seconds: number, seed: number): Float32Array {
  let x = seed * 7919, loud = 0, last = 0;
  const next = () => ((x = (x * 48271) % 2147483647) / 2147483647);
  return Float32Array.from({ length: seconds * 8000 }, (_, i) => {
    if (i % 1200 === 0) loud = next() > 0.35 ? 0.1 + next() * 0.4 : 0;
    return (last = last * 0.6 + (next() - 0.5) * loud);
  });
}
const noisier = (sound: Float32Array) => { const hiss = talk(20, 99); return sound.map((v, i) => 0.3 * v + 0.05 * hiss[i]); };
const st = () => useProjectStore.getState();
const clips = () => st().project.timeline.tracks.flatMap((t) => t.clips);
const targetsOf = (name: string, id: string) => {
  const s = getSurface(name)!;
  return resolveTargetClips(st().project, s, s.appliesTo.includes("project") ? {} : { clipIds: [id] })[0];
};
async function run(name: string, config: unknown, id = "a") {
  const s = getSurface(name)!;
  const bad = validateSurfaceConfig(s, config);
  if (bad) return { ok: false, error: bad } as { ok: boolean; error?: string; note?: string };
  return s.apply(targetsOf(name, id), config, { project: st().project, store: st() as never });
}
const read = (name: string, id = "a") =>
  getSurface(name)!.read!(targetsOf(name, id), { project: st().project, store: st() as never }) as any;

beforeEach(() => {
  const titles = new TitleEngine(), graphics = new GraphicsEngine();
  useEngineStore.setState({
    titleEngine: titles, getTitleEngine: () => titles, graphicsEngine: graphics, getGraphicsEngine: () => graphics,
  } as never);
  getSpeedEngine().clear();
  // Its state is plain data; only drawing needs the GPU the test has not got.
  Object.assign(getEffectsBridge(), { initialized: true, clipColorGrading: new Map(), clipEffects: new Map() });
  st().createNewProject();
  const p = st().project;
  useProjectStore.setState({
    clipUndoStack: [],
    project: {
      ...p,
      mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 10, channels: 2 } }] },
      timeline: { ...p.timeline, duration: 8, tracks: [{ id: "t", type: "video", name: "Video 1", locked: false, hidden: false, muted: false, solo: false, transitions: [], clips: [clipOf("a", 0), clipOf("b", 4)] }] },
    } as unknown as Project,
  });
});

describe("clip-edits", () => {
  it("slips inside the source and says how far it can go", async () => {
    expect((await run("clip-edits", { op: "slip", seconds: 3 })).ok).toBe(true);
    expect(clips()[0]).toMatchObject({ startTime: 0, duration: 4, inPoint: 5, outPoint: 9 });
    expect((await run("clip-edits", { op: "slip", seconds: 3 })).error).toMatch(/Allowed: -5 to 1/);
  });

  it("rolls the cut and leaves the outside edges alone", async () => {
    expect((await run("clip-edits", { op: "roll", seconds: 1 })).ok).toBe(true);
    const [a, b] = clips();
    expect([a.startTime, a.duration, b.startTime, b.duration, b.inPoint]).toEqual([0, 5, 5, 3, 3]);
    expect((await run("clip-edits", { op: "roll", seconds: 1 }, "b")).error).toMatch(/no clip starts where/);
  });

  it("slides a clip between its neighbours", async () => {
    const { project } = st();
    const [t] = project.timeline.tracks;
    useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [{ ...t, clips: [...t.clips, clipOf("c", 8)] }] } } });
    for (const seconds of [1.5, -1]) expect((await run("clip-edits", { op: "slide", seconds }, "b")).ok).toBe(true);
    expect(["a", "b", "c"].map((id) => clips().find((c) => c.id === id)!).map((c) => [c.startTime, c.duration, c.inPoint, c.outPoint])).toEqual([
      [0, 4.5, 2, 6.5], [4.5, 4, 2, 6], [8.5, 3.5, 2.5, 6],
    ]);
    expect((await run("clip-edits", { op: "slide", seconds: 9 }, "b")).error).toMatch(/Allowed: -2.5 to 3.4/);
    expect((await run("clip-edits", { op: "slide", seconds: 1 }, "a")).error).toMatch(/right before and right after/);
  });

  it("keeps the settings of a transition, and refuses one it does not know", async () => {
    expect((await run("clip-transitions", { type: "slide", durationSec: 0.5, params: { direction: "up" } })).ok).toBe(true);
    expect(st().project.timeline.tracks[0].transitions[0].params).toMatchObject({ direction: "up", v: 2 });
    expect((await run("clip-transitions", { type: "slide", params: { speed: 3 } })).error).toMatch(/speed/);
  });

  it("puts an SRT in as real captions, styles them and gives them back", async () => {
    const srt = "1\n00:00:00,500 --> 00:00:02,000\nHello there";
    expect((await st().importSRT(srt)).success).toBe(true);
    expect(await st().applySubtitleStylePreset("bold")).toBe(true);
    expect(st().getAllTextClips()[0]).toMatchObject({ text: "Hello there", startTime: 0.5, style: { fontFamily: "Impact", color: "#ffff00" } });
    expect((await st().exportSRT()).trim()).toBe(srt);
  });

  it("duplicates with trim and speed, in one undo step", async () => {
    getSpeedEngine().setClipSpeed("a", 2, 4);
    const depth = st().actionHistory;
    expect((await run("clip-edits", { op: "duplicate" })).ok).toBe(true);
    const copy = clips().find((c) => c.id !== "a" && c.id !== "b")!;
    expect(copy).toMatchObject({ inPoint: 2, outPoint: 6, duration: 4 });
    expect(getSpeedEngine().getClipSpeed(copy.id)).toBe(2);
    expect(depth.canUndo()).toBe(true);
    await st().undo();
    expect(st().project.timeline.tracks).toHaveLength(1);
  });

  it("separate-audio keeps the trim and mutes the picture, so the sound is not doubled", async () => {
    expect((await run("clip-edits", { op: "separate-audio" })).ok).toBe(true);
    const sound = st().project.timeline.tracks.find((t) => t.type === "audio")!.clips[0];
    expect(sound).toMatchObject({ inPoint: 2, outPoint: 6, duration: 4 });
    expect(sound.muted).toBeFalsy();
    expect(st().getClip("a")!.muted).toBe(true);
    await st().undo();
    expect(st().getClip("a")!.muted).toBeFalsy();
    expect(st().project.timeline.tracks).toHaveLength(1);
  });
});

describe("graphics", () => {
  it("adds, reads back, changes and removes", async () => {
    expect((await run("graphics", { op: "add", shape: "star", points: 7, startTime: 1, duration: 2, position: { x: -300 } })).ok).toBe(true);
    const [made] = read("graphics");
    expect(made).toMatchObject({ kind: "shape", shape: "star", points: 7, startTime: 1, duration: 2, position: { x: -300, y: 0 } });
    expect((await run("graphics", { op: "update", clipId: made.clipId, duration: 3, fill: { color: "#ff0000" } })).ok).toBe(true);
    expect(read("graphics")[0]).toMatchObject({ duration: 3, points: 7, fill: { color: "#ff0000", opacity: 1 } });
    expect((await run("graphics", { op: "remove", clipId: made.clipId })).ok).toBe(true);
    expect(read("graphics")).toEqual([]);
  });

  it("takes a size in pixels and says it back", async () => {
    await run("graphics", { op: "add", shape: "rectangle", size: { width: 600, height: 90 }, cornerRadius: 20 });
    const [made] = read("graphics");
    expect(made).toMatchObject({ cornerRadius: 20, stroke: { width: 0 } });
    expect(made.size).toEqual({ width: 600, height: 90 });
    await run("graphics", { op: "update", clipId: made.clipId, size: { width: 300 } });
    expect(read("graphics")[0].size).toEqual({ width: 300, height: 45 });
    expect((await run("graphics", { op: "update", clipId: made.clipId, size: { width: 1 }, scale: { x: 2 } })).error).toMatch(/^size and scale/);
  });

  // 31 Dec 2026: an agent spent ten minutes on the plain colour behind an end card.
  it("covers the whole frame, over the footage and under the title that was there", async () => {
    await run("graphics", { op: "add", shape: "star", startTime: 0, duration: 4 });
    const { width, height } = st().project.settings;
    const r = await run("graphics", { op: "add", shape: "rectangle", coverFrame: true, startTime: 1, duration: 2, fill: { color: "#ffffff" } });
    expect(r.ok, r.error).toBe(true);
    const card = read("graphics").find((g: any) => g.shape === "rectangle");
    expect(card).toMatchObject({ size: { width, height }, position: { x: 0, y: 0 } });
    expect(r.note).toMatch(/under /);
    const order = st().project.timeline.tracks.map((t) => t.id);
    expect(order.indexOf(card.trackId)).toBe(order.indexOf("t") - 1);
    expect(order.indexOf(card.trackId)).toBeGreaterThan(order.indexOf(read("graphics").find((g: any) => g.shape === "star").trackId));
    // No colour asked for: black, never the bright blue of a new shape.
    expect((await run("graphics", { op: "add", shape: "rectangle", coverFrame: true, startTime: 4, duration: 1 })).ok).toBe(true);
    expect(read("graphics").find((g: any) => g.startTime === 4).fill.color).toBe("#000000");
    expect((await run("graphics", { op: "add", shape: "rectangle", coverFrame: true, scale: { x: 3 } })).error).toMatch(/^coverFrame/);
  });

  it("refuses what it cannot do, by field", async () => {
    expect((await run("graphics", { op: "add" })).error).toMatch(/exactly one of: shape, svg, emoji/);
    expect((await run("graphics", { op: "add", emoji: "x", fill: { color: "red" } })).error).toMatch(/^fill: only for a shape/);
    expect((await run("graphics", { op: "remove", clipId: "nope" })).error).toMatch(/no graphic "nope"/);
  });

  it("is one step on the main history, there and back", async () => {
    const history = st().actionHistory;
    history.beginGroup("t");
    const watch = watchCreations("t");
    await run("graphics", { op: "add", shape: "circle" });
    watch.join();
    history.endGroup();
    expect(st().clipUndoStack).toHaveLength(0);
    const tracks = st().project.timeline.tracks.length;
    await st().undo();
    expect(read("graphics")).toEqual([]);
    expect(st().project.timeline.tracks).toHaveLength(tracks - 1);
    await st().redo();
    expect(read("graphics")).toHaveLength(1);
  });
});

describe("markers, captions file, text animation", () => {
  it("markers add once, change, and come off", async () => {
    await run("markers", { op: "add", time: 2, label: "Drop" });
    await run("markers", { op: "add", time: 2, label: "Drop" });
    const [m, ...rest] = read("markers");
    expect(rest).toEqual([]);
    await run("markers", { op: "update", markerId: m.markerId, time: 3 });
    expect(read("markers")[0]).toMatchObject({ time: 3, label: "Drop" });
    await run("markers", { op: "remove", markerId: m.markerId });
    expect(read("markers")).toEqual([]);
  });

  it("an SRT goes in as captions, comes back out, and is not added twice", async () => {
    const srt = "1\n00:00:00,500 --> 00:00:02,000\nHello\n\n2\n00:00:02,000 --> 00:00:03,000\nthere";
    expect((await run("captions-file", { srt })).note).toBe("2 caption(s) added");
    expect(read("captions-file").srt).toBe(srt);
    expect((await run("captions-file", { srt })).note).toBe("0 caption(s) added");
    expect((await run("captions-file", { srt: "not an srt" })).error).toMatch(/^srt: line 1/);
  });
});

describe("effects", () => {
  it("names the field and the allowed values", async () => {
    expect((await run("video-effects", { op: "add", effectType: "sparkle" })).error).toMatch(/effectType/);
    expect((await run("video-effects", { op: "add", effectType: "blur", params: { radius: 999 } })).error).toMatch(/params\.radius/);
    expect((await run("audio-effects", { op: "add", effect: { type: "denoise" } })).error).toMatch(/effect\.type/);
    expect((await run("audio-effects", { op: "add", effect: { type: "eq" } })).error).toMatch(/effect\.params\.bands/);
  });

  it("an audio effect is one undo, and the same again changes nothing", async () => {
    const add = { op: "add", effect: { type: "noiseReduction", params: { reduction: 0.6 } } };
    expect((await run("audio-effects", add)).note).toMatch(/^added/);
    expect((await run("audio-effects", add)).note).toMatch(/nothing changed/);
    await useProjectStore.getState().undo();
    expect(read("audio-effects")).toBeNull();
    await useProjectStore.getState().redo();
    expect(read("audio-effects")).toEqual([expect.objectContaining({ type: "noiseReduction", params: { reduction: 0.6 } })]);
  });

  it("adding a type twice changes the one there", async () => {
    await run("video-effects", { op: "add", effectType: "blur", params: { radius: 4 } });
    await run("video-effects", { op: "add", effectType: "blur", params: { radius: 9 } });
    expect(read("video-effects")).toEqual([expect.objectContaining({ type: "blur", params: expect.objectContaining({ radius: 9 }) })]);
    await run("audio-effects", { op: "add", effect: { type: "gain", params: { value: 2 } } });
    await run("audio-effects", { op: "add", effect: { type: "gain", params: { value: 0.5 } } });
    expect(read("audio-effects")).toEqual([expect.objectContaining({ type: "gain", params: { value: 0.5 } })]);
  });

  it("a preset reads back until something is changed by hand", async () => {
    await run("filter-preset", { preset: "cinematic-noir" });
    expect(read("filter-preset")).toEqual({ preset: "cinematic-noir", strength: 100 });
    await run("filter-preset", { preset: "cinematic-noir", strength: 40 });
    expect(read("filter-preset")).toEqual({ preset: "cinematic-noir", strength: 40 });
    await run("video-effects", { op: "add", effectType: "blur", params: { radius: 9 } });
    expect(read("filter-preset")).toBeNull();
    await run("filter-preset", { preset: "none" });
    expect(read("video-effects")).toBeNull();
  });

  it("copy-effects replaces the look, and a second time does nothing", async () => {
    await run("video-effects", { op: "add", effectType: "blur", params: { radius: 9 } }, "b");
    await run("color-advanced", { hsl: { reds: { hue: 90 } } }, "b");
    await run("clip-edits", { op: "copy-effects", fromClipId: "b" });
    expect(read("color-advanced")).toEqual(read("color-advanced", "b"));
    expect(read("video-effects")[0]).toMatchObject({ type: "blur", params: { radius: 9 } });
    expect((await run("clip-edits", { op: "copy-effects", fromClipId: "b" })).note).toBe("same effects");
  });

  it("colour parts are set and taken off one at a time", async () => {
    await run("color-advanced", { hsl: { blues: { saturation: -1 } }, wheels: { gain: 1.2 } });
    expect(read("color-advanced")).toEqual({
      hsl: { blues: { hue: 0, saturation: -1, luminance: 0 } }, wheels: expect.objectContaining({ gain: 1.2, lift: 0 }),
    });
    await run("color-advanced", { hsl: null });
    expect(read("color-advanced")).toEqual({ wheels: expect.objectContaining({ gain: 1.2 }) });
    expect((await run("color-advanced", { lut: { cube: "nonsense" } })).error).toMatch(/^lut\.cube/);
    expect((await run("color-advanced", { curves: { rgb: [{ x: 1, y: 1 }, { x: 0, y: 0 }] } })).error).toMatch(/^curves\.rgb/);
  });
});

describe("multicam", () => {
  const twoCameras = () => {
    const { project } = st();
    const [t] = project.timeline.tracks;
    useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [
      { ...t, clips: [{ ...clipOf("wide", 0), duration: 8, inPoint: 0, outPoint: 8 }] },
      { ...t, id: "t2", clips: [{ ...clipOf("close", 1), trackId: "t2", duration: 6, inPoint: 2, outPoint: 8 }] },
    ] } } });
  };

  it("shows one camera at a time and one camera's sound throughout", async () => {
    twoCameras();
    const r = await run("multicam", { angles: ["wide", "close"], cuts: [{ time: 2, angle: "close" }, { time: 5, angle: "wide" }] });
    expect(r).toMatchObject({ ok: true, note: expect.stringMatching(/^3 shots/) });
    const seen = st().project.timeline.tracks.map((t) => t.clips.map((c) => [c.startTime, c.startTime + c.duration, c.inPoint, !!c.muted]));
    expect(seen).toEqual([[[0, 2, 0, true], [5, 8, 5, true]], [[2, 5, 3, true]], [[0, 8, 0, false]]]);
  });

  it("says a camera on a hidden track would be black instead of cutting to it", async () => {
    twoCameras();
    const { project } = st();
    const tracks = project.timeline.tracks.map((t) => (t.id === "t2" ? { ...t, hidden: true } : t));
    useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
    const r = await run("multicam", { angles: ["wide", "close"], cuts: [{ time: 2, angle: "close" }] });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("t2 is hidden") });
  });

  describe("syncBySound", () => {
    let sounds: Record<string, Float32Array>;
    beforeEach(() => {
      twoCameras();
      const { project } = st();
      const items = ["wide", "close"].map((id) => ({ id, name: id, type: "video", metadata: { duration: 12, channels: 1 } }));
      const tracks = project.timeline.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c, mediaId: c.id })) }));
      useProjectStore.setState({ project: { ...project, mediaLibrary: { items }, timeline: { ...project.timeline, tracks } } as unknown as Project });
      vi.spyOn(offsets, "soundForOffset").mockImplementation(async (m) => sounds[(m as { id: string }).id] ?? null);
    });
    afterEach(() => { vi.restoreAllMocks(); });
    const where = () => { const c = st().getClip("close")!; return [c.startTime, c.duration, c.inPoint].map((v) => +v.toFixed(3)); };

    it("moves the second camera into step and cuts there", async () => {
      sounds = { wide: talk(12, 1), close: noisier(talk(12, 1).subarray(1.25 * 8000)) };
      const r = await run("multicam", { angles: ["wide", "close"], syncBySound: true, cuts: [{ time: 4, angle: "close" }] });
      expect(r).toMatchObject({ ok: true, note: expect.stringMatching(/^close moved by 2\.250s; 2 shots/) });
      expect(st().project.timeline.tracks[1].clips.map((c) => [c.startTime, +c.inPoint.toFixed(3)])).toEqual([[4, 2.75]]);
    });

    it("cuts off what was filmed before the timeline begins", async () => {
      sounds = { wide: talk(12, 1).subarray(4 * 8000), close: noisier(talk(12, 1)) };
      expect(await run("multicam", { angles: ["wide", "close"], syncBySound: true })).toMatchObject({ ok: true });
      expect(where()).toEqual([0, 4, 4]);
    });

    it("moves nothing when they did not hear the same", async () => {
      sounds = { wide: talk(12, 1), close: talk(12, 2) };
      const r = await run("multicam", { angles: ["wide", "close"], syncBySound: true, cuts: [{ time: 4, angle: "close" }] });
      expect(r.error).toMatch(/^syncBySound: close has no clear match with wide.*Nothing was moved/);
      expect(where()).toEqual([1, 6, 2]);
      expect(clips()).toHaveLength(2);
    });
  });

  it("the sound stops with the film", async () => {
    twoCameras();
    await run("multicam", { angles: ["wide", "close"], cuts: [{ time: 2, angle: "close" }] });
    const [sound] = st().project.timeline.tracks.at(-1)!.clips;
    expect([sound.startTime, sound.duration]).toEqual([0, 7]);
  });

  it("refuses a camera that was not rolling, and changes nothing", async () => {
    twoCameras();
    const r = await run("multicam", { angles: ["wide", "close"], cuts: [{ time: 6, angle: "close" }, { time: 7.5, angle: "wide" }] });
    expect(r.error).toMatch(/cuts\[0\]: close covers 1s to 7s, not 6s to 7.5s/);
    expect(clips()).toHaveLength(2);
  });
});
