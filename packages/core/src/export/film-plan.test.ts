import { describe, expect, it, vi } from "vitest";
import { filmPlanOf, type FilmHelp } from "./film-plan";
import { VideoEngine } from "../video/video-engine";
import type { Project } from "../types/project";

// The renderer brings its decoding worker along, which expects a worker's own `self`.
vi.hoisted(() => { (globalThis as { self?: unknown }).self ??= globalThis; });

const T = (o: object = {}) => ({ position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, fitMode: "cover", ...o });
const clip = (id: string, startTime: number, duration: number, inPoint: number, o: object = {}) => ({
  id, mediaId: "v", trackId: "t", startTime, duration, inPoint, outPoint: inPoint + duration, effects: [], audioEffects: [], transform: T(), volume: 1, keyframes: [], ...o,
});
const track = (id: string, type: string, clips: object[], o: object = {}) => ({ id, type, name: id, clips, transitions: [], hidden: false, muted: false, ...o });
const words = (s: string) => s.split(" ").map((text, i) => ({ text, start: i * 0.5, end: i * 0.5 + 0.5 }));
const title = (id: string, startTime: number, duration: number, o: object = {}) => ({ id, trackId: "x", startTime, duration, text: id, style: {}, transform: T(), keyframes: [], ...o });

const engine = new VideoEngine();
const project = (tracks: object[], duration = 4): Project => ({
  id: "p", name: "p", settings: { width: 1080, height: 1920, frameRate: 30, sampleRate: 48000, channels: 2 },
  mediaLibrary: { items: [{ id: "v", type: "video", name: "v.mp4" }, { id: "g", type: "image", name: "g.gif" }] }, timeline: { duration, tracks },
}) as unknown as Project;
const drawnAt: number[] = [];
const plan = (tracks: object[], text: object[] = [], help: Partial<FilmHelp> = {}, duration = 4) => {
  drawnAt.length = 0;
  return filmPlanOf(project(tracks, duration), {
    duration, poseOf: (c, t, s) => engine.poseOf(c, t, s), sizeOf: async () => ({ width: 1080, height: 1920 }),
    overlayAt: async (_p, t) => { drawnAt.push(t); return { blob: new Blob(["x"]), x: 1, y: 2, width: 3, height: 4 }; },
    overlays: { text: text as never, other: [] }, ...help,
  });
};
const made = async (...a: Parameters<typeof plan>) => { const r = await plan(...a); if (!r.ok) throw new Error(r.why); return r; };
const refused = async (...a: Parameters<typeof plan>) => { const r = await plan(...a); return r.ok ? "" : r.why; };
const fade = (a: string, b: string, o: object = {}) => ({ id: a + b, clipAId: a, clipBId: b, type: "crossfade", duration: 0.4, params: { v: 2 }, ...o });

describe("a video written down for a phone", () => {
  it("says plain clips plainly, the lower track first", async () => {
    const { plan: p, media } = await made([track("top", "video", [clip("b", 1, 1, 7, { transform: T({ scale: { x: 0.5, y: 0.5 } }) })]), track("t", "video", [clip("a", 0, 4, 2)])]);
    expect(p).toMatchObject({ width: 1080, height: 1920, fps: 30, duration: 4 });
    expect(p.clips).toEqual([
      { file: "v", start: 0, end: 4, x: 0, y: 0, width: 1080, height: 1920, from: 2 },
      { file: "v", start: 1, end: 2, x: 270, y: 480, width: 540, height: 960, from: 7 },
    ]);
    expect(media).toEqual(["v"]);
  });

  it("lays a crossfade over the clip that is going, in the export's own window and curve", async () => {
    const { plan: p } = await made([track("t", "video", [clip("a", 0, 2, 0), clip("b", 2, 2, 5)], { transitions: [fade("a", "b")] })]);
    const [a, b] = p.clips;
    expect(a.end).toBeCloseTo(2.2, 3);
    expect(b.start).toBeCloseTo(1.8, 3);
    expect(a.opacity).toBeUndefined();
    expect(b.poses![0][4]).toBeLessThan(0.01);
    expect(b.poses![6][4]).toBeCloseTo(0.5, 3);
    expect(b.poses![b.poses!.length - 1][4]).toBe(1);
    expect(b.poses![0][5]).toBeCloseTo(4.8, 3);
  });

  it("holds the first frame of a clip that has nothing before it", async () => {
    const { plan: p } = await made([track("t", "video", [clip("a", 0, 2, 0), clip("b", 2, 2, 0)], { transitions: [fade("a", "b")] })]);
    expect(p.clips[1].poses!.slice(0, 7).map((x) => x[5])).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("follows a zoom frame by frame", async () => {
    const k = (property: string, time: number, value: number) => ({ id: property + time, property, time, value, easing: "linear" });
    const { plan: p } = await made([track("t", "video", [clip("a", 0, 4, 0, { keyframes: [k("scale.x", 0, 1), k("scale.x", 4, 2), k("scale.y", 0, 1), k("scale.y", 4, 2)] })])]);
    expect(p.clips[0].poses).toHaveLength(120);
    expect(p.clips[0].poses![60].slice(0, 4)).toEqual([-270, -480, 1620, 2880]);
  });

  it("puts a crop outside the frame, and refuses one that leaves room beside it", async () => {
    const crop = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
    const { plan: p } = await made([track("t", "video", [clip("a", 0, 4, 0, { transform: T({ crop }) })])]);
    expect(p.clips[0]).toMatchObject({ x: -135, y: -240, width: 1350, height: 2400 });
    expect(await refused([track("t", "video", [clip("a", 0, 4, 0, { transform: T({ crop, scale: { x: 0.5, y: 0.5 } }) })])])).toBe("a crop with room beside it");
  });

  it("draws one picture for as long as a caption stays the same, and a new one when a word lights", async () => {
    const { plan: p, pictures } = await made([track("x", "text", []), track("t", "video", [clip("a", 0, 4, 0)])], [title("still", 0, 1), title("spoken", 2, 1, { captionWords: words("two words") })]);
    expect(p.clips.slice(1).map((c) => [c.start, c.end])).toEqual([[0, 1], [2, 2.5], [2.5, 3]]);
    expect(pictures).toHaveLength(3);
    expect(p.clips[1]).toMatchObject({ file: "t0", picture: true, x: 1, y: 2, width: 3, height: 4 });
  });

  it("leaves out hidden tracks", async () => {
    const { plan: p } = await made([track("x", "text", [], { hidden: true }), track("t", "video", [clip("a", 0, 4, 0)]), track("h", "video", [clip("b", 0, 4, 0, { effects: [{ type: "blur" }] })], { hidden: true })], [title("no", 0, 1)]);
    expect(p.clips).toHaveLength(1);
  });

  it.each([
    ["an effect", [track("t", "video", [clip("a", 0, 4, 0, { effects: [{ type: "blur", enabled: true, params: {} }] })])]],
    ["a blend", [track("t", "video", [clip("a", 0, 4, 0, { blendMode: "screen" })])]],
    ["a turned picture", [track("t", "video", [clip("a", 0, 4, 0, { transform: T({ rotation: 5 }) })])]],
    ["round corners", [track("t", "video", [clip("a", 0, 4, 0, { transform: T({ borderRadius: 20 }) })])]],
    ["a nested sequence", [track("t", "video", [clip("a", 0, 4, 0, { metadata: { compoundClipId: "n" } })])]],
    ["a moving or drawn picture", [track("t", "video", [clip("a", 0, 4, 0, { mediaId: "g" })])]],
    ['the "wipe" transition', [track("t", "video", [clip("a", 0, 2, 0), clip("b", 2, 2, 0)], { transitions: [fade("a", "b", { type: "wipe" })] })]],
    ['the "crossfade" transition', [track("t", "video", [clip("a", 0, 2, 0), clip("b", 2, 2, 0)], { transitions: [fade("a", "b", { params: {} })] })]],
  ])("refuses %s, by name", async (why, tracks) => {
    expect(await refused(tracks)).toBe(why);
  });

  it("refuses a colour look the app keeps, and a file it cannot read", async () => {
    const one = [track("t", "video", [clip("a", 0, 4, 0)])];
    expect(await refused(one, [], { graded: () => true })).toBe("a colour look");
    expect(await refused(one, [], { sizeOf: async () => null })).toBe("a file that cannot be read");
  });
});
