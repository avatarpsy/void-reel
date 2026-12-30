import { beforeEach, describe, expect, it } from "vitest";
import { ActionExecutor } from "./action-executor";
import { getSpeedEngine } from "../video/speed-engine";
import type { Action, Clip, Project } from "../types";

/**
 * A cut must not change what plays. Splitting a 2x, reversed or ramped clip
 * used the wrong part of the source and lost the speed on the second half;
 * splitting an animated one started the move again (30 Dec 2026).
 */
const make = (over: Partial<Clip> = {}): Project => ({
  id: "p", name: "p", createdAt: 0, modifiedAt: 0,
  settings: { width: 100, height: 100, frameRate: 30, sampleRate: 48000, channels: 2 },
  mediaLibrary: { items: [] },
  timeline: {
    duration: 10, subtitles: [], markers: [],
    tracks: [{
      id: "t", type: "video", name: "t", locked: false, hidden: false, muted: false, solo: false, transitions: [],
      clips: [{
        id: "a", mediaId: "m", trackId: "t", startTime: 0, duration: 8, inPoint: 1, outPoint: 9, effects: [], audioEffects: [],
        transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
        volume: 1, keyframes: [], ...over,
      }],
    }],
  },
}) as unknown as Project;

const engine = getSpeedEngine();
const clips = (p: Project) => [...p.timeline.tracks[0].clips].sort((x, y) => x.startTime - y.startTime);
const act = (type: string, params: object) => ({ type, id: type, timestamp: 1, params }) as unknown as Action;
/** Which second of the file is on screen at `t`. */
const shown = (p: Project, t: number) => {
  const c = clips(p).find((x) => t >= x.startTime && t < x.startTime + x.duration)!;
  return c.inPoint + engine.getSourceTimeAtPlaybackTime(c.id, t - c.startTime);
};

const retimes: Record<string, () => void> = {
  "2x": () => { engine.setClipSpeed("a", 2, 8); },
  "half speed": () => { engine.setClipSpeed("a", 0.5, 8); },
  reversed: () => { engine.setReverse("a", true, 8); },
  "a ramp": () => { engine.initializeClip("a", 8); engine.addSpeedKeyframe("a", 0, 1); engine.addSpeedKeyframe("a", 4, 4); },
  "a ramp backwards": () => { engine.initializeClip("a", 8); engine.addSpeedKeyframe("a", 0, 1); engine.addSpeedKeyframe("a", 4, 4); engine.setReverse("a", true); },
};

describe("splitting a retimed clip", () => {
  beforeEach(() => engine.clear());

  for (const [name, set] of Object.entries(retimes)) {
    it(`${name}: every moment shows the same source, and undo puts it back`, async () => {
      set();
      const duration = engine.getEffectiveDuration("a");
      const p = make({ duration });
      const at = Array.from({ length: 12 }, (_, i) => (duration * (i + 0.5)) / 12);
      const before = at.map((t) => shown(p, t));
      const x = new ActionExecutor();
      expect((await x.execute(act("clip/split", { clipId: "a", time: duration * 0.4 }), p)).success).toBe(true);
      expect(clips(p)).toHaveLength(2);
      at.forEach((t, i) => expect(shown(p, t)).toBeCloseTo(before[i], 1));
      await x.undo(p);
      expect(clips(p)).toHaveLength(1);
      at.forEach((t, i) => expect(shown(p, t)).toBeCloseTo(before[i], 2));
    });
  }

  it("trimming a 2x clip keeps its speed", async () => {
    engine.setClipSpeed("a", 2, 8);
    const p = make({ duration: 4 });
    await new ActionExecutor().execute(act("clip/trim", { clipId: "a", outPoint: 5 }), p);
    expect(clips(p)[0].duration).toBe(2);
    expect(shown(p, 1.5)).toBe(4);
  });

  it("leaves a plain clip split as it always was", async () => {
    const p = make();
    await new ActionExecutor().execute(act("clip/split", { clipId: "a", time: 3 }), p);
    expect(clips(p).map((c) => [c.startTime, c.duration, c.inPoint, c.outPoint])).toEqual([[0, 3, 1, 4], [3, 5, 4, 9]]);
  });
});

it("a move carries on over the cut", async () => {
  const p = make({ keyframes: [{ id: "k", time: 0, property: "rotation", value: 0, easing: "linear" }, { id: "l", time: 8, property: "rotation", value: 80, easing: "linear" }] });
  await new ActionExecutor().execute(act("clip/split", { clipId: "a", time: 2 }), p);
  expect(clips(p)[1].keyframes.map((k) => k.time)).toEqual([-2, 6]);
});

describe("a cut saved by an older build comes back as it was", () => {
  beforeEach(() => engine.clear());

  it("undo and redo of a trim keep the stored length, not a newly worked out one", async () => {
    engine.setClipSpeed("a", 1.05, 8);
    const p = make({ duration: 8 / 1.05 });
    const x = new ActionExecutor();
    await x.execute(act("clip/trim", { clipId: "a", outPoint: 6 }), p);
    // The older build left the length undivided by the speed.
    const old = clips(p)[0] as { duration: number };
    old.duration = 5;
    engine.respan("a", 8);
    await x.undo(p);
    expect(clips(p)[0].duration).toBeCloseTo(8 / 1.05, 6);
    await x.redo(p);
    expect(clips(p)[0]).toMatchObject({ duration: 5, inPoint: 1, outPoint: 6 });
    expect(engine.getClipSpeedData("a")!.originalDuration).toBe(8);
  });

  it("a redone track keeps the name and role it had", async () => {
    const p = make();
    const x = new ActionExecutor();
    await x.execute(act("track/add", { trackType: "audio" }), p);
    Object.assign(p.timeline.tracks[1], { name: "Dialogue", role: "dialogue" });
    await x.undo(p);
    expect(p.timeline.tracks).toHaveLength(1);
    await x.redo(p);
    expect(p.timeline.tracks[1]).toMatchObject({ name: "Dialogue", role: "dialogue" });
  });
});
