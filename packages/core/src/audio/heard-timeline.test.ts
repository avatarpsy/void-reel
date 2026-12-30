import { describe, expect, it } from "vitest";
import type { Clip, Effect, Project, Transition } from "../types";
import { currentSound } from "./audio-effects-engine";
import { clipLevels, clipPan, gainAt, panAt, scheduleGain, schedulePan } from "./clip-levels";
import { heardTimeline } from "./heard-timeline";

const clip = (id: string, startTime: number, duration: number, inPoint: number, more: Partial<Clip> = {}): Clip =>
  ({ id, mediaId: id[0], trackId: "t", startTime, duration, inPoint, outPoint: inPoint + duration, volume: 1, effects: [], keyframes: [], transform: {}, ...more }) as unknown as Clip;
const project = (clips: Clip[], transitions: Partial<Transition>[] = []): Project => ({
  settings: {},
  mediaLibrary: { items: ["a", "b"].map((id) => ({ id, type: "video", metadata: { duration: 10, channels: 2 } })) },
  timeline: { duration: 0, tracks: [{ id: "t", type: "video", clips, transitions }] },
}) as unknown as Project;
const heard = (p: Project) => heardTimeline(p).tracks[0].clips;
const at = (c: Clip, t: number) => gainAt(clipLevels(c), c.duration, t - c.startTime);
const fade = (params: Record<string, unknown> = { sound: true }, duration = 1) =>
  [{ id: "x", clipAId: "a", clipBId: "b", type: "crossfade" as const, duration, params }];
const reverb: Effect = { id: "r", type: "reverb", enabled: true, params: { roomSize: 0.5, wetLevel: 0.5, ...currentSound("reverb") } };

describe("sound under a crossfade", () => {
  const a = clip("a", 0, 4, 2), b = clip("b", 4, 4, 3);

  it("lays the two recordings over each other for as long as the picture blends", () => {
    const [x, y] = heard(project([a, b], fade()));
    expect([x.startTime, x.duration, x.inPoint]).toEqual([0, 4.5, 2]);
    expect([y.startTime, y.duration, y.inPoint]).toEqual([3.5, 4.5, 2.5]);
    expect([at(x, 3.5), at(y, 3.5), at(x, 4.5), at(y, 4.5)].map((v) => +v.toFixed(3))).toEqual([1, 0, 0, 1]);
    for (const t of [3.6, 3.8, 4, 4.3]) expect(at(x, t) ** 2 + at(y, t) ** 2).toBeCloseTo(1, 1);
  });

  it("keeps the hard cut of a crossfade that does not ask for sound", () => {
    expect(heard(project([a, b], fade({})))).toEqual([a, b]);
    expect(heard(project([a, b], fade({ sound: false })))).toEqual([a, b]);
  });

  it("uses only what the recordings have", () => {
    const [x, y] = heard(project([clip("a", 0, 4, 5.8), clip("b", 4, 4, 0)], fade()));
    expect(x.duration).toBeCloseTo(4.2);
    expect(y).toMatchObject({ startTime: 4, duration: 4 });
    const none = [clip("a", 0, 4, 6), clip("b", 4, 4, 0)];
    expect(heard(project(none, fade()))).toEqual(none);
  });

  it("adds up to the recording itself over a split", () => {
    const [x, y] = heard(project([a, clip("b", 4, 2, 6, { mediaId: "a" })], fade()));
    for (const t of [3.6, 4, 4.3]) expect(at(x, t) + at(y, t)).toBeCloseTo(1, 5);
  });

  it("keeps the clip's own volume, line and speed", () => {
    const line = [0, 4].map((time) => ({ id: `${time}`, time, property: "volume", value: time ? 0.5 : 0.1, easing: "linear" as const }));
    const [x, y] = heard(project([{ ...a, keyframes: line }, { ...b, speed: 2, duration: 2, volume: 0.3 }], fade()));
    expect(at(x, 2)).toBeCloseTo(0.3);
    expect([y.inPoint, y.duration]).toEqual([2, 2.5]);
    expect(at(y, 5)).toBeCloseTo(0.3);
  });

  it("does not wake a muted clip, or reach over a gap", () => {
    const muted = [{ ...a, muted: true }, b];
    expect(heard(project(muted, fade()))).toEqual(muted);
    const apart = [a, { ...b, startTime: 5 }];
    expect(heard(project(apart, fade()))).toEqual(apart);
  });
});

describe("what rings after a clip", () => {
  it("follows the clip at the level it ended with, as long as the room is", () => {
    const [, ring] = heard(project([clip("a", 1, 4, 0, { audioEffects: [reverb], volume: 0.4 })]));
    expect(ring).toMatchObject({ id: "a|ring", startTime: 5, duration: 2.25, volume: 0.4, inPoint: 0 });
  });

  it("is not there without reverb or delay, after a fade out, or when muted", () => {
    for (const more of [{ audioEffects: [{ ...reverb, enabled: false }] }, { audioEffects: [reverb], fade: { fadeIn: 0, fadeOut: 1 } }, { audioEffects: [reverb], muted: true }]) {
      expect(heard(project([clip("a", 1, 4, 0, more)]))).toHaveLength(1);
    }
  });

  it("is not doubled where a split goes on, and is where it does not", () => {
    const first = clip("a", 0, 2, 0, { audioEffects: [reverb] });
    const next = (more: Partial<Clip>) => clip("a2", 2, 2, 2, { audioEffects: [reverb], ...more });
    const rings = (p: Project) => heard(p).map((c) => c.id).filter((id) => id.endsWith("ring"));
    expect(rings(project([first, next({})]))).toEqual(["a2|ring"]);
    expect(rings(project([first, next({ audioEffects: [] })]))).toEqual(["a|ring"]);
    expect(rings(project([first, next({ inPoint: 5 })]))).toEqual(["a|ring", "a2|ring"]);
  });

  it("stays away from an effect saved before effects rang on", () => {
    const old = (type: string): Effect => ({ id: type, type, enabled: true, params: { wetLevel: 0.5, time: 0.5 } });
    expect(heard(project([clip("a", 1, 4, 0, { audioEffects: [old("reverb"), old("delay")] })]))).toHaveLength(1);
    const [, ring] = heard(project([clip("a", 1, 4, 0, { audioEffects: [old("delay"), reverb] })]));
    expect(ring.duration).toBe(2.25);
  });

  it("ends an endless echo", () => {
    const echo: Effect = { id: "d", type: "delay", enabled: true, params: { time: 2, feedback: 0.95, wetLevel: 0.5, ...currentSound("delay") } };
    const [, ring] = heard(project([clip("a", 0, 4, 0, { audioEffects: [echo] })]));
    expect(ring.duration).toBe(10);
    expect(ring.fade?.fadeOut).toBe(5);
  });
});

describe("a clip that moves from left to right", () => {
  const line = [[0, -1], [4, 1]].map(([time, value]) => ({ id: `p${time}`, time, property: "pan", value, easing: "linear" as const }));
  const place = (c: Clip, t: number) => +panAt(clipPan(c), t - c.startTime).toFixed(3);

  it("keeps its place while a crossfade starts it earlier", () => {
    const [x, y] = heard(project([clip("a", 0, 4, 2, { keyframes: line }), clip("b", 4, 4, 3, { keyframes: line })], fade()));
    expect([0, 2, 4, 4.4].map((t) => place(x, t))).toEqual([-1, 0, 1, 1]);
    expect([3.6, 4, 6, 8].map((t) => place(y, t))).toEqual([-1, -1, 0, 1]);
  });

  it("rings on where it ended", () => {
    const [, ring] = heard(project([clip("a", 1, 4, 0, { audioEffects: [reverb], keyframes: line })]));
    expect(place(ring, 6)).toBe(1);
  });

  it("is in the same place whichever piece is rendered, with the track's own place added", () => {
    const calls: [string, number, number][] = [];
    const param = { cancelScheduledValues() {}, setValueAtTime: (v: number, at: number) => calls.push(["set", v, at]), linearRampToValueAtTime: (v: number, at: number) => calls.push(["ramp", v, at]) };
    const long = clipPan({ effects: [], keyframes: [{ ...line[0], time: 0 }, { ...line[1], time: 20 }] });
    schedulePan(param as unknown as AudioParam, long, 0.1, 15, 30, 2);
    expect(calls).toEqual([["set", 0.6, 2], ["ramp", 1.1, 7], ["ramp", 1.1, 17]]);
  });
});

describe("a clip rendered in pieces", () => {
  // Music under a whole film: ducked by a volume line, 1.5 s fade in, 4 s fade out.
  const film = clip("a", 0, 136.91, 0, {
    fade: { fadeIn: 1.5, fadeOut: 4 },
    keyframes: [[29.3, 0.282], [30.2, 0.94], [30.8, 0.282], [133.26, 0.282], [134.16, 0.94]].map(([time, value]) => ({ id: `${time}`, time, property: "volume", easing: "linear", value })) as Clip["keyframes"],
  });
  const levels = clipLevels(film);
  /** The level at `t` when the film is rendered in windows of `size` seconds. */
  const played = (t: number, size: number) => {
    const from = Math.floor(t / size) * size;
    const line: [number, number][] = [];
    const param = { cancelScheduledValues() {}, setValueAtTime: (v: number, at: number) => line.push([at, v]), linearRampToValueAtTime: (v: number, at: number) => line.push([at, v]) };
    scheduleGain(param as unknown as AudioParam, levels, film.duration, from, Math.min(from + size, film.duration), 0);
    const i = line.findIndex(([at]) => at >= t - from);
    const [[t0, a], [t1, b]] = [line[Math.max(0, i - 1)], line[i]];
    return t1 > t0 ? a + ((b - a) * (t - from - t0)) / (t1 - t0) : b;
  };

  it("fades where the clip fades, not at the edge of every piece", () => {
    for (const t of [14.5, 15.2, 28, 29, 29.9, 30.1, 45, 119, 120.5]) {
      expect(played(t, 15)).toBeCloseTo(gainAt(levels, film.duration, t), 3);
    }
    expect(played(29, 15)).toBeCloseTo(0.282);
  });

  it("keeps the fade out at the end of the film", () => {
    expect(played(132, 15)).toBeCloseTo(0.282);
    expect(played(134.16, 15)).toBeCloseTo(0.94 * (2.75 / 4), 2);
    expect(played(135.91, 15)).toBeCloseTo(0.94 / 4, 2);
    expect(played(136.9, 15)).toBeLessThan(0.01);
  });
});
