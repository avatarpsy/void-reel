/** The sound of a crossfade, asked for through the surface, on the real store. */
import { beforeEach, describe, expect, it } from "vitest";
import { heardTimeline, type Clip, type Project } from "@openreel/core";
import { useProjectStore } from "../../stores/project-store";
import { surface } from "./clip-transitions";

const st = () => useProjectStore.getState();
const clip = (id: string, startTime: number, mediaId = "m"): Clip => ({
  id, mediaId, trackId: "v", startTime, duration: 4, inPoint: 2, outPoint: 6, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
} as Clip);
const load = (clips: Clip[], transitions: unknown[] = []) => useProjectStore.setState({
  project: {
    ...st().project,
    mediaLibrary: { items: [{ id: "m", name: "m.mp4", type: "video", metadata: { duration: 30, channels: 2 } }, { id: "s", name: "s.png", type: "image", metadata: {} }] },
    timeline: { ...st().project.timeline, tracks: [{ id: "v", type: "video", name: "v", locked: false, hidden: false, muted: false, solo: false, transitions, clips }] },
  } as unknown as Project,
});
const run = (config: object) => surface.apply({ id: "a", kind: "video", trackId: "v", raw: {} } as never, config, { project: st().project, store: st() } as never);
const now = () => st().project.timeline.tracks[0].transitions[0];
const reaches = () => heardTimeline(st().project).tracks[0].clips[0].duration;

describe("clip-transitions · sound", () => {
  beforeEach(() => { st().createNewProject(); load([clip("a", 0), clip("b", 4)]); });

  it("a new crossfade takes the sound along, and undo takes all of it back", async () => {
    expect(await run({ type: "crossfade", durationSec: 1 })).toMatchObject({ ok: true, note: expect.stringContaining("sound too") });
    expect(reaches()).toBeCloseTo(4.5);
    await st().undo();
    expect(now()).toBeUndefined();
    await st().redo();
    expect(now().params.sound).toBe(true);
  });

  it("turns off and on again without touching the rest, one undo step each", async () => {
    await run({ type: "crossfade", durationSec: 1 });
    await run({ params: { sound: false } });
    expect(now()).toMatchObject({ type: "crossfade", duration: 1, params: { sound: false } });
    expect(reaches()).toBe(4);
    await run({ durationSec: 0.6 });
    expect(now()).toMatchObject({ duration: 0.6, params: { sound: false } });
    await st().undo();
    await st().undo();
    expect(now()).toMatchObject({ duration: 1, params: { sound: true } });
  });

  it("leaves a saved crossfade cutting hard until asked", async () => {
    load([clip("a", 0), clip("b", 4)], [{ id: "old", clipAId: "a", clipBId: "b", type: "crossfade", duration: 1, params: {} }]);
    expect(reaches()).toBe(4);
    await run({ durationSec: 0.8 });
    expect(reaches()).toBe(4);
    await run({ params: { sound: true } });
    expect(reaches()).toBeCloseTo(4.4);
  });

  it("other transitions keep their options and change the sound only when asked", async () => {
    await run({ type: "wipe", params: { direction: "up" } });
    expect(now().params).toEqual({ direction: "up", v: 2 });
    load([clip("a", 0), clip("b", 4, "s")]);
    await run({ type: "crossfade" });
    expect(now().params.sound).toBeUndefined();
  });

  it("takes its look mark, a direction and the sound together, and reads back without the mark", async () => {
    await run({ type: "crossfade" });
    expect(now().params).toEqual({ sound: true, v: 2 });
    await run({ type: "crossfade", params: { sound: false } });
    expect(now().params).toEqual({ sound: false, v: 2 });
    expect(await run({ type: "wipe", params: { direction: "up", sound: true } })).toMatchObject({ ok: true });
    expect(now().params).toEqual({ direction: "up", sound: true, v: 2 });
    expect(reaches()).toBeGreaterThan(4);
    const read = surface.read!({ id: "a", kind: "video", trackId: "v", raw: {} } as never, { project: st().project, store: st() } as never);
    expect(read).toMatchObject([{ params: { direction: "up", sound: true } }]);
    expect(JSON.stringify(read)).not.toContain('"v"');
    expect(await run({ type: "wipe", params: { sound: "yes" } })).toMatchObject({ ok: false });
    expect(await run({ type: "wipe", params: { loudness: 1 } })).toMatchObject({ ok: false, error: expect.stringContaining("sound") });
  });

  it("leaves a crossfade saved before this as it was saved, look and sound", () => {
    const old = { id: "old", clipAId: "a", clipBId: "b", type: "crossfade", duration: 1, params: {} };
    load([clip("a", 0), clip("b", 4)], [old]);
    expect(now()).toEqual(old);
    expect(reaches()).toBe(4);
  });

  it("says so when no recording goes on past the cut", async () => {
    load([{ ...clip("a", 0), inPoint: 26, outPoint: 30 }, { ...clip("b", 4), inPoint: 0, outPoint: 4 }]);
    expect((await run({ type: "crossfade" })).note).toMatch(/still changes at the cut/);
  });
});
