/**
 * Auto Cut Silence over a take that has already been cut into pieces.
 *
 * Module 2 of the Creator Course: the agent cuts a take by its words, so the
 * take is several clips of one file. Auto Cut Silence looked only at the
 * selected clip, and on any clip that did not start at 0 it also passed the
 * split an offset where `clip/split` wants a timeline time, so every cut on a
 * later piece was refused and skipped while the toast said it was done.
 *
 * The cut is driven through the REAL project store and action executor, so a
 * green run means the splits and ripples were accepted, not that a mock was
 * called.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip, Project } from "@openreel/core";

vi.mock("../services/auto-save", () => ({
  autoSaveManager: {
    startAutoSave: vi.fn(),
    stopAutoSave: vi.fn(),
    triggerSave: vi.fn(),
    getRecentSaves: vi.fn().mockResolvedValue([]),
    loadSave: vi.fn(),
    deleteSave: vi.fn(),
  },
  initializeAutoSave: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./media-bridge", () => ({
  getMediaBridge: vi.fn(() => ({ isInitialized: vi.fn().mockReturnValue(true) })),
  initializeMediaBridge: vi.fn().mockResolvedValue(undefined),
}));

import { useProjectStore } from "../stores/project-store";
import {
  DEFAULT_SILENCE_SETTINGS,
  getSilenceCutBridge,
  silenceOnPieces,
  takePieces,
} from "./silence-cut-bridge";

const clip = (id: string, trackId: string, mediaId: string, startTime: number, duration: number, inPoint: number, extra: Partial<Clip> = {}): Clip => ({
  id,
  mediaId,
  trackId,
  startTime,
  duration,
  inPoint,
  outPoint: inPoint + duration,
  effects: [],
  audioEffects: [],
  transform: {
    position: { x: 0.5, y: 0.5 },
    scale: { x: 1, y: 1 },
    rotation: 0,
    anchor: { x: 0.5, y: 0.5 },
    opacity: 1,
  },
  volume: 1,
  keyframes: [],
  ...extra,
});

const track = (id: string, type: "video" | "audio", clips: Clip[]) => ({
  id,
  type,
  name: id,
  clips,
  transitions: [],
  locked: false,
  hidden: false,
  muted: false,
  solo: false,
});

/**
 * A 20 s take cut by its words into three pieces on the picture track:
 *   piece A plays source 0-6 at timeline 0-6
 *   piece B plays source 8-14 at timeline 6-12
 *   piece C plays source 16-20 at timeline 12-16
 * and a music bed on its own track under the whole thing.
 */
function project(): Project {
  return {
    id: "p",
    name: "Take",
    createdAt: 0,
    modifiedAt: 0,
    settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 48000, channels: 2 },
    mediaLibrary: { items: [] },
    timeline: {
      tracks: [
        track("t-video", "video", [
          clip("A", "t-video", "take", 0, 6, 0),
          clip("B", "t-video", "take", 6, 6, 8),
          clip("C", "t-video", "take", 12, 4, 16),
        ]),
        track("t-music", "audio", [clip("M", "t-music", "music", 0, 16, 0)]),
      ],
      subtitles: [],
      duration: 16,
      markers: [],
    },
  } as unknown as Project;
}

const NO_PAD = { ...DEFAULT_SILENCE_SETTINGS, paddingBefore: 0, paddingAfter: 0, minSilenceDuration: 0.3 };

describe("the pieces of a take", () => {
  it("are every clip of the same file on the same track, in timeline order", () => {
    const tracks = [
      { id: "t1", clips: [
        { id: "c2", mediaId: "take", startTime: 6, duration: 6, inPoint: 8 },
        { id: "other", mediaId: "broll", startTime: 12, duration: 3, inPoint: 0 },
        { id: "c1", mediaId: "take", startTime: 0, duration: 6, inPoint: 0 },
      ] },
      // Same file on another track: a different layer, never cut from here.
      { id: "t2", clips: [{ id: "c9", mediaId: "take", startTime: 0, duration: 20, inPoint: 0 }] },
    ];
    const take = takePieces(tracks, "c2");
    expect(take?.trackId).toBe("t1");
    expect(take?.pieces.map((p) => p.id)).toEqual(["c1", "c2"]);
  });

  it("is nothing for a clip that is on no track", () => {
    expect(takePieces([{ id: "t1", clips: [] }], "ghost")).toBeNull();
  });
});

describe("silences placed on the pieces", () => {
  const pieces = [
    { id: "A", mediaId: "take", startTime: 0, duration: 6, inPoint: 0 },
    { id: "B", mediaId: "take", startTime: 6, duration: 6, inPoint: 8 },
  ];

  it("finds the pauses in every piece, in timeline seconds", () => {
    // Source silences: 2-3 (in A), 6-8 (the end of A + the part cut out), 10-11.5 (in B).
    const out = silenceOnPieces([{ start: 2, end: 3 }, { start: 5, end: 8 }, { start: 10, end: 11.5 }], pieces, NO_PAD);
    expect(out.map((r) => [r.clipId, r.start, r.end])).toEqual([
      ["A", 2, 3],
      ["A", 5, 6],
      ["B", 8, 9.5],
    ]);
  });

  it("keeps a breath beside speech but not at a piece's own edge", () => {
    const pad = { ...NO_PAD, paddingBefore: 0.1, paddingAfter: 0.2 };
    const [mid, tail] = silenceOnPieces([{ start: 2, end: 3 }, { start: 5, end: 9 }], pieces.slice(0, 1), pad);
    expect(mid.start).toBeCloseTo(2.1);
    expect(mid.end).toBeCloseTo(2.8);
    // The silence runs past the piece's end, where the take was already cut:
    // the cut goes to the edge.
    expect(tail.start).toBeCloseTo(5.1);
    expect(tail.end).toBeCloseTo(6);
  });

  it("drops pauses shorter than the minimum", () => {
    expect(silenceOnPieces([{ start: 2, end: 2.2 }], pieces, NO_PAD)).toEqual([]);
  });

  it("maps a sped-up piece through its speed", () => {
    const fast = [{ id: "F", mediaId: "take", startTime: 10, duration: 5, inPoint: 0, speed: 2 }];
    const [r] = silenceOnPieces([{ start: 4, end: 6 }], fast, NO_PAD);
    expect(r.start).toBeCloseTo(12);
    expect(r.end).toBeCloseTo(13);
  });
});

describe("cutting the silence out of every piece", () => {
  beforeEach(() => {
    useProjectStore.getState().loadProject(project());
  });

  const clipsOf = (trackId: string) =>
    useProjectStore.getState().project.timeline.tracks.find((t) => t.id === trackId)!.clips
      .map((c) => ({ start: +c.startTime.toFixed(3), dur: +c.duration.toFixed(3), in: +c.inPoint.toFixed(3) }))
      .sort((a, b) => a.start - b.start);

  it("cuts pauses in pieces that do not start at 0 and ripples the take", async () => {
    // One pause inside A (1-2), one inside B (timeline 8-9 = source 10-11),
    // one inside C (timeline 13-14 = source 17-18).
    const regions = [
      { start: 1, end: 2, duration: 1 },
      { start: 8, end: 9, duration: 1 },
      { start: 13, end: 14, duration: 1 },
    ];
    const res = await getSilenceCutBridge().cutSilence("A", regions);

    expect(res.success).toBe(true);
    expect(res.cut).toBe(3);
    expect(res.removed).toBeCloseTo(3);
    // 16 s of take, 3 s of pauses gone, nothing left in a hole.
    expect(clipsOf("t-video")).toEqual([
      { start: 0, dur: 1, in: 0 },
      { start: 1, dur: 4, in: 2 },
      { start: 5, dur: 2, in: 8 },
      { start: 7, dur: 3, in: 11 },
      { start: 10, dur: 1, in: 16 },
      { start: 11, dur: 2, in: 18 },
    ]);
    // The music on the other track is not this clip and is never touched.
    expect(clipsOf("t-music")).toEqual([{ start: 0, dur: 16, in: 0 }]);
  });

  it("cuts a pause that runs to a piece's edge", async () => {
    const res = await getSilenceCutBridge().cutSilence("B", [{ start: 10, end: 12, duration: 2 }]);
    expect(res.cut).toBe(1);
    expect(clipsOf("t-video").map((c) => [c.start, c.dur])).toEqual([[0, 6], [6, 4], [10, 4]]);
  });

  it("is one undo step for the whole take", async () => {
    await getSilenceCutBridge().cutSilence("A", [
      { start: 1, end: 2, duration: 1 },
      { start: 8, end: 9, duration: 1 },
    ]);
    expect(clipsOf("t-video")).toHaveLength(5);
    await useProjectStore.getState().undo();
    expect(clipsOf("t-video")).toEqual([
      { start: 0, dur: 6, in: 0 },
      { start: 6, dur: 6, in: 8 },
      { start: 12, dur: 4, in: 16 },
    ]);
  });

  it("refuses a clip that is not on the timeline", async () => {
    const res = await getSilenceCutBridge().cutSilence("ghost", [{ start: 1, end: 2, duration: 1 }]);
    expect(res.success).toBe(false);
    expect(res.cut).toBe(0);
  });
});
