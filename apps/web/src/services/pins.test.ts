import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { animateTransform, type Clip } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";
import { pinOf, startPins } from "./pins";
import { clipFollows, type Track } from "./tracking";

const initial = useProjectStore.getState();
const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
const clip = (id: string, extra = {}): Clip => ({ id, mediaId: id === "b" ? "logo" : "film", trackId: "t", startTime: 0, duration: 4, inPoint: 0, outPoint: 4, effects: [], audioEffects: [], volume: 1, keyframes: [], transform, ...extra }) as unknown as Clip;
/** A thing that goes right by a tenth of a 1000 px picture a second. */
const track: Track = {
  clipId: "a", points: Array.from({ length: 121 }, (_, i) => ({ t: i / 30, x: 0.5 + i / 300, y: 0.5, width: 0.1, height: 0.1 })),
  marked: 0, from: 0, to: 4, lostAfter: null, lostBefore: null, gaps: [], checkFrom: null, checkBefore: null,
};
const put = (clips: Clip[]) => useProjectStore.setState({
  project: { ...initial.project, settings: { ...initial.project.settings, width: 1000, height: 1000, frameRate: 30 }, mediaLibrary: { items: [] } as never, timeline: { ...initial.project.timeline, tracks: [{ id: "t", type: "video", clips }] as never } },
});
const now = (id: string) => useProjectStore.getState().getClip(id)!;
const change = (id: string, to: Partial<Clip>) => put(useProjectStore.getState().project.timeline.tracks[0].clips.map((c) => (c.id === id ? { ...c, ...to } : c)));
/** Where the pinned clip is, at a second of the timeline. */
const x = (time: number) => animateTransform(now("b").transform, now("b").keyframes, time - now("b").startTime).position.x;

beforeAll(startPins);
afterEach(() => useProjectStore.setState(initial, true));

describe("a clip pinned to something in footage", () => {
  it("stays on it when the footage is moved, trimmed or split, and is back where it was after an undo", () => {
    put([clip("a"), clip("b")]);
    clipFollows(track, "b");
    const first = now("b").keyframes, before = now("a");
    expect(x(2)).toBeCloseTo(200, 0);
    change("a", { startTime: 1 });
    expect(x(2)).toBeCloseTo(100, 0);
    change("a", { startTime: 0, inPoint: 1, duration: 3 });
    expect(x(2)).toBeCloseTo(300, 0);
    change("a", before);
    expect(now("b").keyframes).toEqual(first);
    // Split at 2 s, and a second cut out of the later part.
    put([clip("a", { duration: 2, outPoint: 2 }), clip("a2", { startTime: 2, duration: 1, inPoint: 3 }), now("b")]);
    expect(x(1)).toBeCloseTo(100, 0);
    expect(x(2.5)).toBeCloseTo(350, 0);
  });

  it("goes with it when the pinned clip itself is moved or shortened", () => {
    put([clip("a"), clip("b", { startTime: 1, duration: 2 })]);
    clipFollows(track, "b");
    const at = x(2);
    change("b", { startTime: 0.5, duration: 3 });
    expect(x(2)).toBeCloseTo(at, 0);
  });

  it("keeps the person's own keyframes once they moved it by hand", () => {
    put([clip("a"), clip("b")]);
    clipFollows(track, "b");
    const own = [{ id: "k", time: 0, property: "position.x", value: 7, easing: "linear" as const }];
    useProjectStore.getState().updateClipKeyframes("b", own);
    expect(pinOf("b")).toBeNull();
    change("a", { startTime: 1 });
    expect(now("b").keyframes).toEqual(own);
  });

  it("waits while the two are apart, and leaves it alone when the footage is another film", () => {
    put([clip("a"), clip("b")]);
    clipFollows(track, "b");
    const first = now("b").keyframes;
    change("a", { startTime: 9 });
    expect(now("b").keyframes).toEqual(first);
    change("a", { startTime: 0 });
    expect(pinOf("b")).not.toBeNull();
    change("a", { mediaId: "other", startTime: 1 });
    expect(now("b").keyframes).toEqual(first);
  });
});
