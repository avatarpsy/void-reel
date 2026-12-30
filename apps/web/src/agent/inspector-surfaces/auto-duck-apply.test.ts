/** Auto-duck on the real store: levels, a line that was there, again, off, undo. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip, Keyframe, Project } from "@openreel/core";

const RATE = 8000;
/** Heard: a voice from 10 to 14 s and from 18 to 20 s. */
const hearClips = vi.fn(async (_p: unknown, _ids: string[], from: number, to: number) => ({
  sampleRate: RATE,
  samples: Float32Array.from({ length: Math.round((to - from) * RATE) }, (_, i) => {
    const t = from + i / RATE;
    return (t >= 10 && t < 14) || (t >= 18 && t < 20) ? 0.3 * Math.sin(i) : 0;
  }),
}));
vi.mock("../../services/timeline-sound", () => ({ hearClips: (...a: Parameters<typeof hearClips>) => hearClips(...a) }));

import { useProjectStore } from "../../stores/project-store";
import { surface } from "./auto-duck";

const clip = (id: string, trackId: string, startTime: number, duration: number, extra: Partial<Clip> = {}): Clip => ({
  id, mediaId: id, trackId, startTime, duration, inPoint: 0, outPoint: duration, effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [], ...extra,
});
const st = () => useProjectStore.getState();
const music = () => st().getClip("music")!;
const line = () => music().keyframes.filter((k) => k.property === "volume").sort((a, b) => a.time - b.time);
const at = (t: number) => {
  const pts = line();
  const i = pts.findIndex((p) => p.time >= t);
  if (i <= 0) return Number(pts.at(i)!.value);
  const [a, b] = [pts[i - 1], pts[i]];
  return Number(a.value) + ((Number(b.value) - Number(a.value)) * (t - a.time)) / (b.time - a.time);
};
const target = () => ({ id: "music", kind: "audio" as const, trackId: "t-mus", raw: music() as never });
const ctx = () => ({ project: st().project, store: st() as never });
const duck = (config = {}) => surface.apply(target(), config, ctx());

beforeEach(() => {
  st().createNewProject();
  const p = st().project;
  const track = (id: string, role: string, clips: Clip[]) => ({ id, role, type: "audio", name: id, locked: false, hidden: false, muted: false, solo: false, transitions: [], clips });
  useProjectStore.setState({
    project: { ...p, timeline: { ...p.timeline, duration: 30, tracks: [
      track("t-dlg", "dialogue", [clip("d1", "t-dlg", 8, 14)]),
      track("t-mus", "music", [clip("music", "t-mus", 0, 30, { volume: 0.2 })]),
    ] } } as unknown as Project,
  });
});

describe("auto-duck", () => {
  it("goes down before the first word and back up in the pauses, from the clip's own level", async () => {
    const r = await duck({ duckTo: 0.25 });
    expect(r).toMatchObject({ ok: true });
    expect(r.note).toContain("waveform");
    expect(at(9)).toBeCloseTo(0.2, 3);
    for (const t of [10, 12, 14, 18, 20]) expect(at(t), `${t}s`).toBeCloseTo(0.05, 3);
    expect(at(16)).toBeCloseTo(0.2, 3);
    expect(Math.max(...line().map((k) => Number(k.value)))).toBeCloseTo(0.2, 3);
  });

  it("run again it replaces itself, and says when nothing changed", async () => {
    await duck();
    expect((await duck()).note).toBe("nothing changed");
    await duck({ duckTo: 0.5 });
    expect(at(12)).toBeCloseTo(0.1, 3);
  });

  it("lies on top of a line that was there, and gives it back when cleared", async () => {
    const own: Keyframe[] = [{ id: "a", time: 0, property: "volume", value: 0, easing: "linear" }, { id: "b", time: 20, property: "volume", value: 1, easing: "linear" }];
    st().updateClipKeyframes("music", own);
    await duck({ duckTo: 0.25 });
    expect(at(5)).toBeCloseTo(0.25, 3);
    expect(at(12)).toBeCloseTo(0.15, 3);
    expect((surface.read!(target(), ctx()) as { ducked: boolean }).ducked).toBe(true);
    await duck({ clear: true });
    expect(music().keyframes).toEqual(own);
    expect((surface.read!(target(), ctx()) as { ducked: boolean }).ducked).toBe(false);
  });

  it("knows a duck saved before ducks were marked, and does not double it", async () => {
    await duck({ duckTo: 0.25 });
    st().updateClipKeyframes("music", music().keyframes.map((k, i) => ({ ...k, id: `kf-${i}` })));
    await duck({ duckTo: 0.25, tailSec: 0.4 });
    expect(at(12)).toBeCloseTo(0.05, 3);
  });

  it("is one undo step", async () => {
    await duck();
    await st().undo();
    expect(music().keyframes).toEqual([]);
  });

  it("moves with the clip's volume", async () => {
    await duck({ duckTo: 0.25 });
    await st().executeAction({ type: "audio/setVolume", id: "v", timestamp: 0, params: { clipId: "music", volume: 0.4 } } as never);
    expect(at(9)).toBeCloseTo(0.4, 3);
    expect(at(12)).toBeCloseTo(0.1, 3);
  });

  it("uses the clip's edges when it cannot listen, and says so", async () => {
    hearClips.mockRejectedValueOnce(new Error("no bytes"));
    const r = await duck();
    expect(r.note).toContain("clip extents, because the voice could not be read (no bytes)");
    expect(at(8)).toBeCloseTo(0.05, 3);
  });

  it("refuses without a voice and names the other tracks", async () => {
    const r = await surface.apply({ ...target(), trackId: "t-dlg" }, {}, ctx());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no narration\/dialogue.*t-mus/);
  });
});
