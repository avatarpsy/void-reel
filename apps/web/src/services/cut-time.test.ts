import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./auto-save", () => ({
  autoSaveManager: {
    startAutoSave: vi.fn(), stopAutoSave: vi.fn(), triggerSave: vi.fn(),
    getRecentSaves: vi.fn().mockResolvedValue([]), loadSave: vi.fn(), deleteSave: vi.fn(),
  },
  initializeAutoSave: vi.fn().mockResolvedValue(undefined),
}));

import type { Clip, MediaItem, Track } from "@openreel/core";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import { applyBoardUpdates, applyForRender } from "./board-updates";
import { planPutIn, planTakeOut, type CutItem } from "./cut-time";

const item = (kind: CutItem["kind"], id: string, startTime: number, duration: number, more: object = {}): CutItem =>
  ({ kind, clip: { id, startTime, duration, inPoint: 0, outPoint: duration, ...more }, media: 60 });
const starts = (p: ReturnType<typeof planTakeOut>) => ("refused" in p ? p.refused : Object.fromEntries(p.set.map((c) => [c.id, [c.startTime, c.duration]])));

describe("time taken out of every track", () => {
  it("moves what is later, drops what was inside, and the music ends with the video", () => {
    const p = planTakeOut([item("picture", "s1", 0, 4), item("picture", "s3", 8, 4), item("overlay", "title", 5, 1), item("overlay", "end", 9, 2), item("music", "bed", 0, 12)], 4, 8);
    expect(starts(p)).toEqual({ s3: [4, 4], end: [5, 2], bed: [0, 8] });
    expect("remove" in p && p.remove).toEqual(["title"]);
  });
  it("a voice that runs across is never cut; one that only spills over keeps its words", () => {
    expect(planTakeOut([item("voice", "v", 0, 12)], 4, 8)).toHaveProperty("refused");
    expect(starts(planTakeOut([item("voice", "v1", 0, 4.3), item("voice", "v3", 7.8, 3)], 4, 8))).toEqual({ v3: [3.8, 3] });
  });
  it("keeps a picture that plays under it: there is no gap to close", () => {
    expect(planTakeOut([item("picture", "talk", 0, 12)], 4, 8)).toHaveProperty("refused");
  });
  it("the music's dips stay under the words they were for", () => {
    const at = (time: number, value: number) => ({ id: `k${time}`, property: "volume", time, value });
    const p = planTakeOut([item("music", "bed", 0, 20, { keyframes: [at(4, 1), at(5, 0.2), at(7, 0.2), at(8, 1), at(12, 1), at(13, 0.2)] })], 4.5, 9);
    if ("refused" in p) throw new Error(p.refused);
    const line = p.set[0]!.keyframes!.map((k) => [Math.round(k.time * 10) / 10, Math.round(Number(k.value) * 100) / 100]);
    expect(line).toEqual([[4, 1], [4.5, 0.6], [4.5, 1], [7.5, 1], [8.5, 0.2]]);
  });
  it("time put in moves what is later and lets the music run on, as far as its file goes", () => {
    const p = planPutIn([item("picture", "s1", 0, 4), item("picture", "s2", 4, 4), { ...item("music", "bed", 0, 8), media: 9 }], 4, 3);
    expect(starts(p)).toEqual({ s2: [7, 4], bed: [0, 9] });
  });
});

describe("through the real store", () => {
  const clip = (id: string, trackId: string, startTime: number, duration: number, more: object = {}) => ({
    id, mediaId: "film", trackId, startTime, duration, inPoint: 0, outPoint: duration, effects: [], audioEffects: [], keyframes: [], volume: 1,
    transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, ...more }) as unknown as Clip;
  const track = (id: string, type: string, clips: Clip[]) => ({ id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false }) as unknown as Track;
  const media = (id: string, type: string) => ({ id, name: id, type, blob: null, metadata: { duration: 30 }, originalUrl: `https://x/${id}` }) as unknown as MediaItem;
  const shot = (n: number, from: number, secs: number) => clip(`clip-video-s${n}`, "track-video", from, secs, { shotId: `s${n}` });
  const caption = (id: string, startTime: number, duration: number) => ({ id, trackId: "track-captions", startTime, duration, text: id, style: {}, transform: {}, keyframes: [] });

  beforeEach(async () => {
    await useEngineStore.getState().initialize?.().catch(() => undefined);
    useProjectStore.getState().createNewProject("cut");
    const s = useProjectStore.getState();
    useProjectStore.setState({ project: { ...s.project, mediaLibrary: { items: [media("film", "video"), media("voice", "audio"), media("song", "audio")] },
      timeline: { ...s.project.timeline, tracks: [
        track("track-video", "video", [shot(1, 0, 4), shot(2, 4, 5), shot(3, 9, 3)]),
        track("track-narration", "audio", [1, 2, 3].map((n) => clip(`clip-narration-s${n}`, "track-narration", [0, 4, 9][n - 1]!, 2, { mediaId: "voice", shotId: `s${n}` }))),
        track("track-music", "audio", [clip("bed", "track-music", 0, 12, { mediaId: "song" })]),
        track("track-captions", "text", []),
      ] } } });
    useEngineStore.getState().getTitleEngine()?.loadTextClips([caption("one", 0, 2), caption("two", 4.2, 2), caption("three", 9, 2)] as never);
  });
  const now = () => Object.fromEntries([...useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips),
    ...(useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? [])].map((c) => [c.id, [c.startTime, c.duration]]));

  it("a shot taken out leaves no gap anywhere, twice is once, and one undo brings it all back", async () => {
    expect(useEngineStore.getState().getTitleEngine()).toBeTruthy();
    const before = now();
    const updates = [{ kind: "remove" as const, shotId: "s2", follow: true }];
    expect(await applyForRender(updates)).toBe("");
    const after = { "clip-video-s1": [0, 4], "clip-video-s3": [4, 3], "clip-narration-s1": [0, 2], "clip-narration-s3": [4, 2], bed: [0, 7], one: [0, 2], three: [4, 2] };
    expect(now()).toEqual(after);
    expect(await applyForRender(updates)).toBe("");
    expect(now()).toEqual(after);
    await useProjectStore.getState().undo();
    expect(now()).toEqual(before);
  });
  it("shorter, then the whole clip again", async () => {
    await applyBoardUpdates([{ kind: "retime", shotId: "s2", durationSec: 3, follow: true }]);
    expect(now()).toMatchObject({ "clip-video-s2": [4, 3], "clip-video-s3": [7, 3], "clip-narration-s3": [7, 2], three: [7, 2], bed: [0, 10] });
    await applyBoardUpdates([{ kind: "retime", shotId: "s2", durationSec: 5, follow: true }]);
    expect(now()).toMatchObject({ "clip-video-s2": [4, 5], "clip-video-s3": [9, 3], three: [9, 2], bed: [0, 12] });
  });
  it("a split shot gets shorter from its end", async () => {
    await useProjectStore.getState().splitClip("clip-video-s2", 7);
    await applyBoardUpdates([{ kind: "retime", shotId: "s2", durationSec: 2.5, follow: true }]);
    expect(now()).toMatchObject({ "clip-video-s2": [4, 2.5], "clip-video-s3": [6.5, 3] });
    expect(useProjectStore.getState().project.timeline.tracks[0]!.clips).toHaveLength(3);
  });
  it("says what could not be done and changes nothing", async () => {
    const s = useProjectStore.getState();
    useProjectStore.setState({ project: { ...s.project, timeline: { ...s.project.timeline, tracks: s.project.timeline.tracks.map((t) =>
      (t.id === "track-narration" ? { ...t, clips: [clip("all", "track-narration", 0, 11, { mediaId: "voice" })] } : t)) } } });
    const before = now();
    expect(await applyForRender([{ kind: "remove", shotId: "s2", title: "Shot 2", follow: true }])).toMatch(/Shot 2.*voice/);
    expect(now()).toEqual(before);
  });
});
