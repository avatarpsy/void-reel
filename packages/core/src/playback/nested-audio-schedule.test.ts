// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";

// The realtime graph builds an AudioContext; this test never plays, so a stub
// is enough to construct the controller.
vi.stubGlobal("AudioContext", class {
  currentTime = 0; state = "suspended"; destination = {}; sampleRate = 44100;
  createGain() { return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {}, disconnect() {} }; }
  createStereoPanner() { return { pan: { value: 0 }, connect() {}, disconnect() {} }; }
  createDynamicsCompressor() { return { connect() {}, disconnect() {}, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} }; }
  createAnalyser() { return { connect() {}, disconnect() {}, fftSize: 0, getFloatTimeDomainData() {} }; }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
});
import { PlaybackController } from "./playback-controller";
import { buildSequenceCompounds } from "../timeline/sequence-compounds";
import type { Clip, Track } from "../types/timeline";
import type { Project } from "../types/project";

/**
 * Regression: the PREVIEW scheduled only the outer timeline's clips, so a
 * nested sequence's narration was decoded but never scheduled — the sequence
 * played silent in the editor while its export had sound. The scheduler must
 * see the same flattened timeline the export mixer does.
 */
const clip = (id: string, trackId: string, startTime: number, duration: number, mediaId: string): Clip => ({
  id, mediaId, trackId, startTime, duration, inPoint: 0, outPoint: duration,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const track = (id: string, type: Track["type"], clips: Clip[]): Track => ({
  id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false,
});

describe("preview audio schedule · nested sequences are heard", () => {
  it("schedules the narration inside a nest, at its place on the master", () => {
    const built = buildSequenceCompounds(
      [
        track("track-video", "video", [clip("v1", "track-video", 10, 4, "mv1"), clip("v2", "track-video", 14, 4, "mv2")]),
        track("track-narration", "audio", [clip("n1", "track-narration", 10.5, 3, "mn1")]),
      ],
      [{ name: "Scene", startTime: 10, endTime: 18 }],
      { idFor: () => "S" },
    );
    const project = {
      id: "p", name: "p", createdAt: 0, modifiedAt: 0,
      settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 44100, channels: 2 },
      mediaLibrary: { items: [
        { id: "mv1", name: "v1", type: "video", originalUrl: "u1" },
        { id: "mv2", name: "v2", type: "video", originalUrl: "u2" },
        { id: "mn1", name: "n1", type: "audio", originalUrl: "u3" },
      ] },
      timeline: { tracks: built.tracks, subtitles: [], duration: 18, markers: [] },
      compoundClips: built.compounds,
    } as unknown as Project;

    const pc = new PlaybackController() as any;
    pc.project = project;
    pc.audioEngine = {};
    const fake = { duration: 3 } as AudioBuffer;
    for (const id of ["mv1", "mv2", "mn1"]) pc.audioBufferCache.set(id, fake);

    const at11 = pc.getAudioClipsAtTime(11) as Array<{ clipId: string; startTime: number }>;
    const narration = at11.find((s) => s.clipId.endsWith("::n1"));
    expect(narration).toBeTruthy();
    expect(narration!.startTime).toBeCloseTo(10.5);
  });
});
