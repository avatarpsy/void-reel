/** beat-sync and loudness on the real store, with only the listening stood in. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TitleEngine, getSpeedEngine, type Clip, type Project } from "@openreel/core";

const RATE = 24000;
let level = 0.05;
/** Drums at 120 BPM, first beat 0.5 s into the clip. */
const drums = (seconds: number) => {
  const x = new Float32Array(Math.round(seconds * RATE));
  for (let t = 0.5, n = 0; t < seconds - 0.1; t += 0.5, n++) {
    for (let i = 0; i < 0.1 * RATE; i++) x[Math.round(t * RATE) + i] += 0.7 * Math.exp(-i / 800) * Math.sin(i * (n % 4 ? 0.3 : 0.015));
  }
  return x;
};
vi.mock("../../services/timeline-sound", () => ({
  hearClips: async (_p: unknown, _ids: string[], from: number, to: number) => ({ samples: drums(to - from), sampleRate: RATE }),
  hearMix: async () => ({ sampleRate: RATE, channels: [Float32Array.from({ length: 5 * RATE }, (_, i) => level * Math.sin(i / 4))] }),
}));

import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { surface as beats } from "./beat-sync";
import { surface as loudness } from "./loudness";

const clip = (id: string, trackId: string, startTime: number, duration: number, extra: Partial<Clip> = {}): Clip => ({
  id, mediaId: "m", trackId, startTime, duration, inPoint: 2, outPoint: 2 + duration, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [], ...extra,
});
const st = () => useProjectStore.getState();
const track = (id: string, type: string, clips: Clip[]) => ({ id, type, name: id, locked: false, hidden: false, muted: false, solo: false, transitions: [], clips });
const load = (video: Clip[], tracks: unknown[] = []) => {
  const p = st().project;
  useProjectStore.setState({
    project: {
      ...p,
      mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 30 } }, { id: "s", name: "s.png", type: "image", metadata: {} }] },
      timeline: { ...p.timeline, tracks: [track("v", "video", video), track("a", "audio", [clip("music", "a", 1, 20)]), ...tracks] },
    } as unknown as Project,
  });
};
const run = (config: object, id = "music") => beats.apply({ id, kind: "audio", trackId: "a", raw: {} }, config, { project: st().project, store: {} }) as Promise<{ ok: boolean; note?: string; error?: string; beats?: number[]; downbeats?: number[] }>;
const shots = () => st().project.timeline.tracks[0].clips.map((c) => [c.startTime, c.duration, c.inPoint].map((n) => Math.round(n * 100) / 100)).sort((a, b) => a[0] - b[0]);

let titles: TitleEngine;
beforeEach(() => {
  titles = new TitleEngine();
  useEngineStore.setState({ titleEngine: titles, getTitleEngine: () => titles } as never);
  getSpeedEngine().clear();
  st().createNewProject();
});

describe("beat-sync", () => {
  it("puts the beats where they are heard on the timeline, saved and undoable", async () => {
    load([clip("x", "v", 0, 4)]);
    const r = await run({ op: "analyze" });
    expect(r.error).toBeUndefined();
    expect(r.beats!.slice(0, 3).map((t) => Math.round(t * 100) / 100)).toEqual([1.5, 2, 2.5]);
    expect(Math.round(r.downbeats![0] * 100) / 100).toBe(1.5);
    expect(st().project.timeline.beatAnalysis).toMatchObject({ bpm: 120, sourceClipId: "music" });
    await st().undo();
    expect(st().project.timeline.beatMarkers ?? []).toEqual([]);
    await st().redo();
    expect(st().project.timeline.beatMarkers!.length).toBeGreaterThan(30);
  });

  it("rolls cuts onto beats with no gap, says which cannot go, and undoes in one step", async () => {
    load([clip("x", "v", 0, 2.1), clip("y", "v", 2.1, 1.9), clip("z", "v", 4, 1.2, { inPoint: 0, outPoint: 1.2 }), clip("w", "v", 5.2, 3, { inPoint: 0, outPoint: 3 })]);
    await run({ op: "analyze" });
    const r = await run({ op: "snap" });
    // w would need footage from before its first frame.
    expect(r.note).toMatch(/snapped 1 cut.*0\.100s.*no footage.*: w/);
    expect(shots()).toEqual([[0, 2, 2], [2, 2, 1.9], [4, 1.2, 0], [5.2, 3, 0]]);
    expect((await run({ op: "snap" })).note).toMatch(/nothing changed/);
    await st().undo();
    expect(shots()[1]).toEqual([2.1, 1.9, 2]);
  });

  it("moves a cut into a still, both ways", async () => {
    load([clip("x", "v", 0, 2.1), clip("i", "v", 2.1, 3, { mediaId: "s", inPoint: 0, outPoint: 3 })]);
    await run({ op: "analyze" });
    await run({ op: "snap" });
    expect(shots()).toEqual([[0, 2, 2], [2, 3.1, 0]]);
  });

  it("cuts a clip on every fourth beat from a bar line", async () => {
    load([clip("x", "v", 0, 8)]);
    await run({ op: "analyze" });
    expect((await run({ op: "cut" }, "x")).note).toBe("4 cut(s) on beats");
    expect(shots()).toEqual([[0, 1.5, 2], [1.5, 2, 3.5], [3.5, 2, 5.5], [5.5, 2, 7.5], [7.5, 0.5, 9.5]]);
    await st().undo();
    expect(shots()).toEqual([[0, 8, 2]]);
  });

  it("fits shots and texts to whole beats, one after another", async () => {
    load([clip("x", "v", 0.1, 1.3), clip("y", "v", 1.4, 2.2), clip("z", "v", 3.6, 2)], [track("t", "text", [])]);
    titles.createTextClip({ id: "w1", trackId: "t", startTime: 2.1, duration: 0.8, text: "one" } as never);
    titles.createTextClip({ id: "w2", trackId: "t", startTime: 3.2, duration: 0.4, text: "two" } as never);
    await run({ op: "analyze" });
    await run({ op: "fit" }, "x");
    expect(shots()).toEqual([[0, 1.5, 2], [1.5, 2, 2], [3.5, 2, 2]]);
    const texts = () => titles.getAllTextClips().map((c) => [c.startTime, c.duration]).sort((a, b) => a[0] - b[0]);
    const id = titles.getAllTextClips()[0].id;
    expect((await run({ op: "fit", mode: "one-per-beat" }, id)).note).toBe("2 of 2 clip(s) on t laid on beats");
    expect(texts()).toEqual([[2, 0.5], [2.5, 0.5]]);
    expect((await run({ op: "fit", mode: "one-per-beat" }, id)).note).toBe("nothing changed");
  });

  it("gives a 2x shot the source it needs, and no more beats than there is footage", async () => {
    load([clip("x", "v", 0, 1.2, { inPoint: 10, outPoint: 12.4, speed: 2 }), clip("y", "v", 1.2, 1.9, { inPoint: 28, outPoint: 29.9 })]);
    getSpeedEngine().setClipSpeed("x", 2, 2.4);
    await run({ op: "analyze" });
    await run({ op: "fit" }, "x");
    expect(shots()[0]).toEqual([0, 1, 10]);
    expect(st().getClip("x")!.outPoint).toBeCloseTo(12, 2);
    expect(shots()[1]).toEqual([1, 2, 28]);
  });

  it("lays an even grid from the clip's start", async () => {
    load([clip("x", "v", 0, 4)]);
    const r = await run({ op: "analyze", bpm: 60 });
    expect(r.beats!.slice(0, 3)).toEqual([1, 2, 3]);
    expect((await run({ op: "clear" })).note).toBe("beat grid cleared");
    expect((await run({ op: "clear" })).note).toBe("nothing changed");
    expect((await run({ op: "snap" })).error).toMatch(/op analyze/);
  });
});

describe("loudness", () => {
  const target = { id: "project", kind: "project" as const, trackId: "", raw: {} };
  const ctx = () => ({ project: st().project, store: {} });
  const read = () => loudness.read!(target, ctx()) as Promise<{ lufs: number; peakDb: number; volume: number }>;

  it("sets the master volume so the film lands on the target, one undo step", async () => {
    level = 0.05;
    const r = await loudness.apply(target, { targetLufs: -14 }, ctx());
    expect(r.note).toMatch(/-14 LUFS/);
    expect((await read()).lufs).toBeCloseTo(-14, 1);
    expect((await loudness.apply(target, { targetLufs: -14 }, ctx())).note).toMatch(/nothing changed/);
    await st().undo();
    expect((await read()).volume).toBe(1);
  });

  it("says when the target is out of reach, and when there is no sound", async () => {
    level = 0.002;
    expect((await loudness.apply(target, { targetLufs: -14 }, ctx())).note).toMatch(/not reached/);
    level = 0;
    expect((await loudness.apply(target, { targetLufs: -14 }, ctx())).error).toMatch(/no sound/);
  });
});
