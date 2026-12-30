import { describe, expect, it } from "vitest";
import type { Clip, Effect, Project, Transition } from "../types";
import { clipLevels, gainAt } from "./clip-levels";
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
const reverb: Effect = { id: "r", type: "reverb", enabled: true, params: { roomSize: 0.5, wetLevel: 0.5 } };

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

  it("ends an endless echo", () => {
    const echo: Effect = { id: "d", type: "delay", enabled: true, params: { time: 2, feedback: 0.95, wetLevel: 0.5 } };
    const [, ring] = heard(project([clip("a", 0, 4, 0, { audioEffects: [echo] })]));
    expect(ring.duration).toBe(10);
    expect(ring.fade?.fadeOut).toBe(5);
  });
});
