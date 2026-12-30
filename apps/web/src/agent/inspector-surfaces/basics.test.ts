import { beforeEach, describe, expect, it } from "vitest";
import { clipSourceTime, getSpeedEngine, TitleEngine, type Clip, type Project } from "@openreel/core";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import { getSurface, resolveTargetClips, SURFACES } from "./index";
import { validateSurfaceConfig } from "./validate-config";

const base = (id: string, startTime = 0): Clip => ({
  id, mediaId: "m", trackId: "t", startTime, duration: 8, inPoint: 0, outPoint: 8, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const st = () => useProjectStore.getState();
const clip = (id = "a") => st().getClip(id)!;
async function run(name: string, config: unknown, clipIds = ["a"]) {
  const s = getSurface(name)!;
  const bad = validateSurfaceConfig(s, config);
  if (bad) return { ok: false, error: bad };
  const ctx = { project: st().project, store: st() as never };
  return s.apply(resolveTargetClips(st().project, s, { clipIds })[0], config, ctx);
}
const read = (name: string) => {
  const s = getSurface(name)!;
  return s.read!(resolveTargetClips(st().project, s, { clipIds: ["a"] })[0], { project: st().project, store: st() as never }) as any;
};

beforeEach(() => {
  const te = new TitleEngine();
  useEngineStore.setState({ titleEngine: te, getTitleEngine: () => te } as never);
  getSpeedEngine().clear();
  st().createNewProject();
  const p = st().project;
  useProjectStore.setState({
    project: {
      ...p,
      timeline: { ...p.timeline, duration: 16, tracks: [{ id: "t", type: "video", name: "Video 1", locked: false, hidden: false, muted: false, solo: false, transitions: [], clips: [base("a"), base("b", 8)] }] },
    } as Project,
  });
});

describe("keyframes", () => {
  it("compiles points, keeps what it was not given, and reads back what it takes", async () => {
    await run("keyframes", { opacity: [{ time: 0, value: 0 }, { time: 1, value: 1 }] });
    const said = { position: [{ time: 0, x: -10, y: 5, easing: "easeOutBack" }, { time: 2, x: 10, y: 5, easing: "linear" }] };
    expect((await run("keyframes", said)).ok).toBe(true);
    const now = read("keyframes");
    expect(now.position).toEqual(said.position);
    expect(now.opacity).toHaveLength(2);
    const once = JSON.stringify(clip().keyframes);
    await run("keyframes", said);
    expect(JSON.stringify(clip().keyframes)).toBe(once);
    await run("keyframes", now);
    expect(read("keyframes")).toEqual(now);
    await run("keyframes", { position: [] });
    expect(read("keyframes").position).toBeUndefined();
    expect(read("keyframes").opacity).toHaveLength(2);
  });

  it("moves the sound left to right, and refuses what nothing reads", async () => {
    const pan = [{ time: 0, value: -1 }, { time: 4, value: 1 }];
    expect((await run("keyframes", { pan })).ok).toBe(true);
    expect(read("keyframes").pan).toEqual(pan);
    expect((await run("keyframes", { pan: [{ time: 0, value: 2 }] })).ok).toBe(false);
    const idle = await run("keyframes", { keyframes: [{ id: "k", time: 0, property: "anchor.x", value: 0 }] });
    expect(idle.error).toContain('"anchor.x"');
    expect(read("keyframes").pan).toEqual(pan);
  });

  it("still takes the raw list", async () => {
    const keyframes = [{ id: "k", time: 0, property: "rotation", value: 3, easing: "linear" }];
    expect((await run("keyframes", { keyframes })).ok).toBe(true);
    expect(clip().keyframes).toEqual(keyframes);
  });

  it("refuses timeline seconds and names the field", async () => {
    expect((await run("keyframes", { opacity: [{ time: 12, value: 1 }] })).error).toMatch(/opacity: time 12 is past the end/);
  });
});

describe("speed ramp", () => {
  const ramp = [{ time: 0, speed: 1, easing: "linear" }, { time: 4, speed: 4, easing: "linear" }];
  it("sets the length, twice the same, reads back, and comes off", async () => {
    await run("speed", { ramp });
    const d = clip().duration;
    expect(d).toBeCloseTo(getSpeedEngine().getEffectiveDuration("a"));
    expect(d).toBeLessThan(4);
    await run("speed", { ramp });
    expect(clip().duration).toBe(d);
    expect((await read("speed")).ramp).toEqual(ramp);
    await run("speed", { ramp: [] });
    expect(clip().duration).toBe(8);
    expect(await read("speed")).toBeNull();
  });
  it("one speed takes the place of a ramp, and slow motion says what it runs over", async () => {
    await run("speed", { ramp });
    const r = await run("speed", { speed: 0.5 });
    expect(getSpeedEngine().getSpeedKeyframes("a")).toEqual([]);
    expect(clip().duration).toBe(16);
    expect((r as any).note).toMatch(/over b/);
  });
  it("speed and ramp together is refused", async () => {
    expect((await run("speed", { speed: 2, ramp })).ok).toBe(false);
  });
});

describe("what moves during a clip when its speed changes", () => {
  const points = [{ id: "kf-entry-opacity-0", time: 0.5, property: "opacity", value: 1 }, { id: "k", time: 2, property: "position.x", value: 5, curve: { x: 1, y: 2 } }, { id: "l", time: 6, property: "position.x", value: 9 }, { id: "kf-exit-opacity-0", time: 7.5, property: "opacity", value: 1 }];
  const times = (id = "a") => clip(id).keyframes.map((k) => Math.round(k.time * 1000) / 1000);
  /** The source picture each middle point sits on. */
  const pictures = () => clip().keyframes.slice(1, 3).map((k) => clipSourceTime(clip(), k.time));
  beforeEach(() => {
    const p = st().project;
    const [track] = p.timeline.tracks;
    const sound = { ...base("s"), trackId: "s", automation: { volume: [{ time: 0, value: 1 }, { time: 4, value: 0.2 }] } };
    useProjectStore.setState({ project: { ...p, timeline: { ...p.timeline, tracks: [
      { ...track, clips: [{ ...base("a"), keyframes: points } as Clip] }, { ...track, id: "s", type: "audio", clips: [sound] },
    ] } } });
  });

  it("stays on its picture, and an entrance and exit keep their length", async () => {
    await run("speed", { speed: 2 });
    expect(times()).toEqual([0.5, 1, 3, 3.5]);
    expect(clip().keyframes[1]).toMatchObject({ curve: { x: 1, y: 2 }, value: 5 });
    await run("speed", { speed: 0.5 });
    expect(times()).toEqual([0.5, 4, 12, 15.5]);
    await run("speed", { speed: 1 });
    expect(times()).toEqual([0.5, 2, 6, 7.5]);
  });
  it("takes linked sound along, or leaves it alone", async () => {
    await run("speed", { speed: 2 });
    expect(clip("s").automation!.volume!.map((v) => v.time)).toEqual([0, 2]);
    await run("speed", { speed: 1, affectLinkedAudio: false });
    expect(clip("s").automation!.volume!.map((v) => v.time)).toEqual([0, 2]);
  });
  it("follows a ramp, there and back", async () => {
    await run("speed", { ramp: [{ time: 1, speed: 0.5, easing: "ease-in-out" }, { time: 5, speed: 4 }] });
    expect(pictures()[0]).toBeCloseTo(2, 3);
    expect(pictures()[1]).toBeCloseTo(6, 3);
    expect(times()[3]).toBeCloseTo(clip().duration - 0.5, 3);
    await run("speed", { ramp: [] });
    expect(times()).toEqual([0.5, 2, 6, 7.5]);
  });
  it("a move plays forwards on a reversed clip", async () => {
    await run("speed", { reversed: true });
    expect(times()).toEqual([0.5, 2, 6, 7.5]);
    await run("speed", { speed: 2 });
    expect(pictures()).toEqual([6, 2]);
  });
  it("both halves of a split keep theirs", async () => {
    await run("speed", { speed: 2 });
    await st().splitClip("a", 2);
    const [left, right] = st().project.timeline.tracks[0].clips;
    await run("speed", { speed: 1 }, [right.id]);
    expect(clip(left.id).keyframes.find((k) => k.property === "position.x")!.time).toBeCloseTo(1);
    const l = clip(right.id).keyframes.filter((k) => k.property === "position.x").at(-1)!;
    expect(clipSourceTime(clip(right.id), l.time)).toBeCloseTo(6);
  });
});

describe("tracks", () => {
  it("adds, changes, orders and removes, and needs no clip", async () => {
    expect((await run("tracks", { op: "add", type: "video", name: "Logo" }, [])).ok).toBe(true);
    let rows = read("tracks");
    expect(rows.map((r: any) => r.name)).toEqual(["Logo", "Video 1"]);
    const trackId = rows[0].trackId;
    await run("tracks", { op: "update", trackId, name: "Mark", position: 1, muted: true, volume: 0.5, pan: -1, hidden: true, solo: true, locked: true });
    rows = read("tracks");
    expect(rows[1]).toMatchObject({ trackId, name: "Mark", position: 1, muted: true, volume: 0.5, pan: -1, hidden: true, solo: true, locked: true });
    await run("tracks", { op: "remove", trackId });
    expect(read("tracks")).toHaveLength(1);
  });
  it("says which tracks there are when the id is wrong", async () => {
    expect((await run("tracks", { op: "remove", trackId: "x" })).error).toMatch(/no track "x".*: t/);
  });
});

it("crop null shows the whole picture again", async () => {
  await run("transform", { crop: { x: 0.25, y: 0, width: 0.5, height: 1 } });
  expect(clip().transform.crop).toBeDefined();
  await run("transform", { crop: null });
  expect(clip().transform.crop).toBeUndefined();
});

describe("a wrong config names the field and what it takes", () => {
  it.each([
    ["blending", { blendMode: "glow" }, /blendMode is "glow"\. Allowed: normal/],
    ["keyframes", { scale: [{ time: 0, value: 1, easing: "smooth" }] }, /scale\[0\]\.easing is "smooth"/],
    ["keyframes", { scale: [{ time: 0 }] }, /scale\[0\] needs one of: value, x, y/],
    ["transform", { opacity: 50 }, /opacity is 50\. Allowed: at least 0, at most 1/],
    ["transform", { position: { X: 1 } }, /position\.X is not a field\. Allowed: x, y/],
    ["transform", { rotation: "ten" }, /rotation is "ten", expected number/],
    ["tracks", { op: "drop" }, /op is "drop"\. Allowed: add, update, remove/],
  ])("%s %j", (name, config, why) => {
    expect(validateSurfaceConfig(SURFACES[name as string], config)).toMatch(why as RegExp);
  });
});
