import { afterEach, describe, expect, it } from "vitest";
import { MASK_DEFAULTS, animateTransform, maskAt, type Clip, type MaskParams } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";
import { clipFollows, maskFollows, putOn, smoothed, stillOn, takeOff, thinned, trackNotes, useTracking, type Track } from "./tracking";

const initial = useProjectStore.getState();
const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
const footage = (id: string, extra = {}): Clip => ({ id, mediaId: "m", trackId: "t", startTime: 0, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects: [], volume: 1, keyframes: [], transform, ...extra }) as unknown as Clip;

/** A thing that goes right by a tenth of the picture a second and doubles in size over four. */
const points = Array.from({ length: 121 }, (_, i) => ({ t: i / 30, x: 0.2 + i / 300, y: 0.5, width: 0.1 + i / 1200, height: 0.1 + i / 1200 }));
const track = (extra: Partial<Track> = {}): Track =>
  ({ clipId: "a", points, marked: 0, from: 0, to: 4, lostAfter: null, lostBefore: null, gaps: [], checkFrom: null, checkBefore: null, ...extra });

function project(clips: Clip[], mask?: Partial<MaskParams>) {
  let effects = mask ? [{ id: "k", type: "mask", enabled: true, params: mask }] : [];
  useProjectStore.setState({
    project: { ...initial.project, settings: { ...initial.project.settings, width: 1000, height: 1000, frameRate: 30 }, mediaLibrary: { items: [] } as never, timeline: { ...initial.project.timeline, tracks: [{ id: "t", type: "video", clips }] as never } },
    getVideoEffects: () => effects as never,
    updateVideoEffect: (_c: string, _id: string, params: object) => (effects = [{ ...effects[0], params: { ...effects[0].params, ...params } }])[0] as never,
  });
  return () => ({ ...MASK_DEFAULTS, ...effects[0].params }) as MaskParams;
}
const clipNow = (id: string) => useProjectStore.getState().getClip(id)!;
afterEach(() => useProjectStore.setState(initial, true));

describe("what follows a tracked thing", () => {
  it("a mask keeps its place on it and grows with it", () => {
    const mask = project([footage("a")], { x: 0.25, y: 0.5, width: 0.2, height: 0.2 });
    expect(maskFollows(track(), "k")).toBeLessThan(5);
    const at = maskAt(mask(), 4);
    expect(at.x).toBeCloseTo(0.6 + 0.05 * 2, 3);
    expect(at.width).toBeCloseTo(0.4, 3);
    expect(maskAt(mask(), 0).x).toBeCloseTo(0.25, 3);
  });

  it("put on again with another offset it starts over, comes off cleanly, and an undone one counts as off", () => {
    project([footage("a"), footage("b")]);
    useTracking.setState({ tracks: { a: track() }, applied: {} });
    const target = { kind: "clip", id: "b" } as const, x = () => animateTransform(clipNow("b").transform, clipNow("b").keyframes, 0).position.x;
    putOn("a", target, {});
    putOn("a", target, { offset: { x: 30, y: 0 } });
    putOn("a", target, { offset: { x: 40, y: 0 } });
    expect(x()).toBeCloseTo(40, 3);
    expect(stillOn("a", useTracking.getState().applied.b)).toBe(true);
    takeOff("a", target);
    expect(clipNow("b").keyframes).toEqual([]);
    expect(stillOn("a", useTracking.getState().applied.b)).toBe(false);
  });

  it("a clip keeps its distance from it, in the frame, where the footage itself is zoomed and moved", () => {
    project([footage("a", { transform: { ...transform, scale: { x: 2, y: 2 }, position: { x: 50, y: 0 } } }), footage("b", { startTime: 1, duration: 2, transform: { ...transform, position: { x: -300, y: -100 } } })]);
    clipFollows(track(), "b", { followSize: false });
    const at = (time: number) => animateTransform(clipNow("b").transform, clipNow("b").keyframes, time).position;
    expect(at(0)).toEqual({ x: -300, y: -100 });
    // A tenth of a 1000 px picture a second, at twice the size.
    expect(at(2).x).toBeCloseTo(-300 + 400, 0);
    expect(at(2).y).toBeCloseTo(-100, 0);
  });

  it("run twice it stays the same, and another clip's own fade is kept", () => {
    const fade = { id: "o", time: 0, property: "opacity", value: 0, easing: "linear" as const };
    project([footage("a"), footage("b", { keyframes: [fade] })]);
    clipFollows(track(), "b");
    const once = clipNow("b").keyframes;
    clipFollows(track(), "b");
    expect(clipNow("b").keyframes).toEqual(once);
    expect(once).toContainEqual(fade);
    expect(once.filter((k) => k.property === "scale.x").at(-1)!.value).toBeCloseTo(2, 1);
  });

  it("told not to follow the size, it takes back the sizes of the run before", () => {
    project([footage("a"), footage("b")]);
    clipFollows(track(), "b");
    clipFollows(track(), "b", { followSize: false });
    expect(clipNow("b").keyframes.some((k) => k.property.startsWith("scale."))).toBe(false);
  });

  it("refuses a clip that is never on screen with it", () => {
    project([footage("a"), footage("b", { startTime: 9 })]);
    expect(() => clipFollows(track(), "b")).toThrow(/same time/);
  });
});

describe("the way it went", () => {
  it("thinned leaves nothing out that is further off than allowed", () => {
    const wavy = points.map((p) => ({ ...p, y: 0.5 + 0.1 * Math.sin(p.t * 3) }));
    const few = thinned(wavy, (p) => p.t, { x: 0.001, y: 0.001 });
    // 43 straight pieces is the least this curve can do with.
    expect(few.length).toBeLessThan(55);
    for (const p of wavy) {
      const j = Math.max(1, few.findIndex((q) => q.t >= p.t)), a = few[j - 1], b = few[j];
      expect(Math.abs(a.y + ((b.y - a.y) * (p.t - a.t)) / (b.t - a.t) - p.y)).toBeLessThan(0.0011);
    }
  });

  it("smoothed calms a shaking way and leaves the marked place alone", () => {
    const shaky = points.map((p, i) => ({ ...p, y: 0.5 + (i % 2 ? 0.01 : -0.01) }));
    const calm = smoothed(shaky, 0.1, 2);
    const jump = (all: typeof shaky) => Math.max(...all.slice(20, 100).map((p, i) => Math.abs(p.y - all[i + 21].y)));
    expect(jump(calm)).toBeLessThan(jump(shaky) / 10);
    expect(calm.find((p) => p.t === 2)!.y).toBeCloseTo(shaky.find((p) => p.t === 2)!.y, 6);
  });

  it("says in seconds where to look", () => {
    expect(trackNotes(track())).toEqual([]);
    const said = trackNotes(track({ lostAfter: 3.68, checkFrom: 2.04 })).join(" ");
    expect(said).toContain("Lost at 3.7 s");
    expect(said).toContain("Check from 2.0 s");
  });
});
