/**
 * Auto Cut Silence over a take that has already been cut into pieces.
 *
 * Module 2 of the Creator Course: the agent cuts a take by its words, so the
 * take is several clips of one file. Auto Cut Silence looked only at the
 * selected clip, and on any clip that did not start at 0 it also passed the
 * split an offset where `clip/split` wants a timeline time, so every cut on a
 * later piece was refused and skipped while the toast said it was done.
 *
 * Pre-deploy review, two more: a sped-up piece was garbled (`clip/split` moves
 * the in point by the timeline offset and ignores speed), and a cut made after
 * the timeline changed landed at the silences' OLD timeline positions.
 *
 * Everything below runs through the REAL project store and action executor,
 * and the last block runs the analysis AND the cut, with only the audio decode
 * stood in. A green run means the splits and ripples were accepted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip, Project } from "@openreel/core";
import { getAudioEngine, getSpeedEngine } from "@openreel/core";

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
  SilenceCutBridge,
  isRetimedNow,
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
  outPoint: inPoint + duration * (extra.speed ?? 1),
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

function project(tracks: ReturnType<typeof track>[], media: string[] = ["take"]): Project {
  return {
    id: "p",
    name: "Take",
    createdAt: 0,
    modifiedAt: 0,
    settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 48000, channels: 2 },
    mediaLibrary: {
      items: media.map((id) => ({
        id,
        name: `${id}.webm`,
        type: "video",
        // Only `arrayBuffer` is read; the decode itself is stood in below.
        blob: { arrayBuffer: async () => new ArrayBuffer(8) },
      })),
    },
    timeline: { tracks, subtitles: [], duration: 30, markers: [] },
  } as unknown as Project;
}

/**
 * A 20 s take cut by its words into three pieces on the picture track:
 *   piece A plays source 0-6 at timeline 0-6
 *   piece B plays source 8-14 at timeline 6-12
 *   piece C plays source 16-20 at timeline 12-16
 * and a music bed on its own track under the whole thing.
 */
const threePieces = () => project([
  track("t-video", "video", [
    clip("A", "t-video", "take", 0, 6, 0),
    clip("B", "t-video", "take", 6, 6, 8),
    clip("C", "t-video", "take", 12, 4, 16),
  ]),
  track("t-music", "audio", [clip("M", "t-music", "music", 0, 16, 0)]),
], ["take", "music"]);

const NO_PAD = { ...DEFAULT_SILENCE_SETTINGS, threshold: -40, paddingBefore: 0, paddingAfter: 0, minSilenceDuration: 0.3 };
const TAKE = { trackId: "t-video", mediaId: "take" };

const clipsOf = (trackId: string) =>
  useProjectStore.getState().project.timeline.tracks.find((t) => t.id === trackId)!.clips
    .map((c) => ({ start: +c.startTime.toFixed(3), dur: +c.duration.toFixed(3), in: +c.inPoint.toFixed(3), media: c.mediaId }))
    .sort((a, b) => a.start - b.start);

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
    expect(take?.mediaId).toBe("take");
    expect(take?.pieces.map((p) => p.id)).toEqual(["c1", "c2"]);
    expect(take?.skipped).toBe(0);
  });

  it("cuts a piece at a steady speed the editor set, where the file is silent", async () => {
    getSpeedEngine().clear();
    useProjectStore.getState().loadProject(project([
      track("t-video", "video", [clip("F", "t-video", "take", 0, 6, 0)]),
    ]));
    // 12 s of source in 6 s.
    const fast = useProjectStore.getState().getClip("F")!;
    getSpeedEngine().setClipSpeed("F", 2, 12);
    Object.assign(fast, { speed: 2, outPoint: 12 });
    expect(isRetimedNow(fast)).toBe(false);
    const bridge = new SilenceCutBridge();
    const res = await bridge.cutSilence({ take: TAKE, sourceSilences: [{ start: 4, end: 6 }], settings: NO_PAD });
    expect(res.cut).toBe(1);
    expect(clipsOf("t-video").map(({ start, dur, in: i }) => [start, dur, i])).toEqual([[0, 2, 0], [2, 3, 6]]);
    getSpeedEngine().clear();
  });

  it("leaves out sped-up and reversed pieces, the selected one included", () => {
    const tracks = [{ id: "t1", clips: [
      { id: "fast", mediaId: "take", startTime: 0, duration: 3, inPoint: 0, speed: 2 },
      { id: "back", mediaId: "take", startTime: 3, duration: 3, inPoint: 6, reversed: true },
      { id: "plain", mediaId: "take", startTime: 6, duration: 3, inPoint: 9 },
    ] }];
    for (const selected of ["fast", "back", "plain"]) {
      const take = takePieces(tracks, selected)!;
      expect(take.pieces.map((p) => p.id)).toEqual(["plain"]);
      expect(take.skipped).toBe(2);
    }
  });

  it("counts a clip retimed in the speed engine as retimed", () => {
    const engine = getSpeedEngine();
    engine.setClipSpeed("ramped", 1.5, 4);
    try {
      expect(isRetimedNow({ id: "ramped", mediaId: "take", startTime: 0, duration: 4, inPoint: 0 })).toBe(true);
      expect(isRetimedNow({ id: "untouched", mediaId: "take", startTime: 0, duration: 4, inPoint: 0 })).toBe(false);
    } finally {
      engine.removeClip("ramped");
    }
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
    // Source silences: 2-3 (in A), 5-8 (the end of A + the part cut out), 10-11.5 (in B).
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
});

describe("cutting timeline regions out of the take", () => {
  beforeEach(() => {
    useProjectStore.getState().loadProject(threePieces());
  });
  const bridge = new SilenceCutBridge();

  it("cuts pauses in pieces that do not start at 0 and ripples the take", async () => {
    // One pause inside A (1-2), one inside B (timeline 8-9 = source 10-11),
    // one inside C (timeline 13-14 = source 17-18).
    const res = await bridge.cutRegions(TAKE, [
      { start: 1, end: 2, duration: 1 },
      { start: 8, end: 9, duration: 1 },
      { start: 13, end: 14, duration: 1 },
    ]);

    expect(res.success).toBe(true);
    expect(res.cut).toBe(3);
    expect(res.removed).toBeCloseTo(3);
    // 16 s of take, 3 s of pauses gone, nothing left in a hole.
    expect(clipsOf("t-video").map(({ start, dur, in: i }) => [start, dur, i])).toEqual([
      [0, 1, 0], [1, 4, 2], [5, 2, 8], [7, 3, 11], [10, 1, 16], [11, 2, 18],
    ]);
    // The music on the other track is not this clip and is never touched.
    expect(clipsOf("t-music").map(({ start, dur }) => [start, dur])).toEqual([[0, 16]]);
  });

  it("cuts a pause that runs to a piece's edge", async () => {
    const res = await bridge.cutRegions(TAKE, [{ start: 10, end: 12, duration: 2 }]);
    expect(res.cut).toBe(1);
    expect(clipsOf("t-video").map((c) => [c.start, c.dur])).toEqual([[0, 6], [6, 4], [10, 4]]);
  });

  it("is one undo step for the whole take", async () => {
    await bridge.cutRegions(TAKE, [
      { start: 1, end: 2, duration: 1 },
      { start: 8, end: 9, duration: 1 },
    ]);
    expect(clipsOf("t-video")).toHaveLength(5);
    await useProjectStore.getState().undo();
    expect(clipsOf("t-video").map(({ start, dur, in: i }) => [start, dur, i])).toEqual([
      [0, 6, 0], [6, 6, 8], [12, 4, 16],
    ]);
  });

  it("refuses a take whose track is gone", async () => {
    const res = await bridge.cutRegions({ trackId: "ghost", mediaId: "take" }, [{ start: 1, end: 2, duration: 1 }]);
    expect(res.success).toBe(false);
    expect(res.cut).toBe(0);
  });
});

/**
 * Analysis AND cut, with only the decode stood in: `AudioContext` returns a
 * buffer and the audio engine's `detectSilence` returns the source silences.
 */
describe("analyse, then cut", () => {
  const realAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext;
  let silences: Array<{ start: number; end: number }> = [];

  beforeEach(() => {
    (globalThis as { AudioContext?: unknown }).AudioContext = class {
      async decodeAudioData() { return { duration: 30 }; }
      close() { return Promise.resolve(); }
    };
    vi.spyOn(getAudioEngine(), "detectSilence").mockImplementation(() => silences as never);
  });
  afterEach(() => {
    (globalThis as { AudioContext?: unknown }).AudioContext = realAudioContext;
    vi.restoreAllMocks();
  });

  /**
   * S4. Piece B plays at 2x. A cut through it went through `clip/split`, which
   * moves the in point by the TIMELINE offset, so the piece after a cut started
   * at the wrong place in the file. B is left alone; A and C are cut where
   * their silences are.
   */
  it("leaves a sped-up piece whole and cuts the others where the file is silent", async () => {
    useProjectStore.getState().loadProject(project([
      track("t-video", "video", [
        clip("A", "t-video", "take", 0, 6, 0),
        clip("B", "t-video", "take", 6, 3, 8, { speed: 2 }), // source 8-14
        clip("C", "t-video", "take", 9, 4, 16),
      ]),
    ]));
    silences = [{ start: 1, end: 2 }, { start: 10, end: 11 }, { start: 17, end: 18 }];
    const bridge = new SilenceCutBridge();

    const analysis = await bridge.analyzeClip("B", NO_PAD);
    expect(analysis.pieceCount).toBe(2);
    expect(analysis.skipped).toBe(1);
    const res = await bridge.cutSilence(analysis);

    expect(res.cut).toBe(2);
    expect(clipsOf("t-video").map(({ start, dur, in: i }) => [start, dur, i])).toEqual([
      [0, 1, 0], [1, 4, 2], // A, its 1-2 s pause gone
      [5, 3, 8], // B, untouched: still source 8 for 3 s at 2x
      [8, 1, 16], [9, 2, 18], // C, its 17-18 s pause gone
    ]);
  });

  it("refuses a take that only has retimed clips, with a reason", async () => {
    useProjectStore.getState().loadProject(project([
      track("t-video", "video", [clip("R", "t-video", "take", 0, 6, 0, { reversed: true })]),
    ]));
    silences = [{ start: 1, end: 2 }];
    await expect(new SilenceCutBridge().analyzeClip("R", NO_PAD)).rejects.toThrow(/one steady speed/);
  });

  /**
   * S5. The result of Analyze was kept in timeline seconds and cut later. Trim
   * or remove something earlier on the track in between and the cuts landed in
   * speech, or on a clip of another file. The cut now places the SOURCE
   * silences on the take as it is at that moment, and splits only the take.
   */
  it("cuts where the silences are now, after the timeline changed", async () => {
    useProjectStore.getState().loadProject(project([
      track("t-video", "video", [
        clip("A", "t-video", "take", 0, 6, 0),
        clip("X", "t-video", "other", 6, 4, 0), // another file between the pieces
        clip("B", "t-video", "take", 10, 6, 8),
        clip("C", "t-video", "take", 16, 4, 16),
      ]),
    ], ["take", "other"]));
    silences = [{ start: 1, end: 2 }, { start: 10, end: 11 }, { start: 17, end: 18 }];
    const bridge = new SilenceCutBridge();

    const analysis = await bridge.analyzeClip("B", NO_PAD);
    // At analysis time: A 1-2, B 12-13, C 17-18.
    expect(analysis.silentRegions.map((r) => [r.start, r.end])).toEqual([[1, 2], [12, 13], [17, 18]]);

    // Then the person removes piece A: everything after it moves 6 s left.
    // The old cut would now split X at 1-2 and C's speech at 12-13.
    await useProjectStore.getState().rippleDeleteClip("A");

    const res = await bridge.cutSilence(analysis);
    expect(res.success).toBe(true);
    expect(res.cut).toBe(2);
    expect(clipsOf("t-video").map(({ start, dur, in: i, media }) => [media, start, dur, i])).toEqual([
      ["other", 0, 4, 0], // X: never split
      ["take", 4, 2, 8], ["take", 6, 3, 11], // B, source 10-11 gone
      ["take", 9, 1, 16], ["take", 10, 2, 18], // C, source 17-18 gone
    ]);
  });

  it("says so when the take has gone since Analyze", async () => {
    useProjectStore.getState().loadProject(threePieces());
    silences = [{ start: 1, end: 2 }];
    const bridge = new SilenceCutBridge();
    const analysis = await bridge.analyzeClip("A", NO_PAD);
    for (const id of ["A", "B", "C"]) await useProjectStore.getState().rippleDeleteClip(id);
    const res = await bridge.cutSilence(analysis);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/no longer on its track/);
  });
});
