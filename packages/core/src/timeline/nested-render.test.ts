import { describe, it, expect } from "vitest";
import type { Clip, Track } from "../types/timeline";
import type { Project } from "../types/project";
import { buildSequenceCompounds } from "./sequence-compounds";
import { getSpeedEngine } from "../video/speed-engine";
import { expandCompoundPictures, expandCompoundOverlays, flattenCompoundAudio } from "./flatten-compounds";

/**
 * Whatever is inside a nested sequence must play exactly as it would flat:
 * picture (with its cuts and transitions), sound (fades, volume lines), and
 * captions (with word timing) — at the right master time, trimmed to the
 * instance's in/out.
 */
const clip = (id: string, trackId: string, startTime: number, duration: number, extra: Partial<Clip> = {}): Clip => ({
  id, mediaId: `m-${id}`, trackId, startTime, duration, inPoint: 0, outPoint: duration,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [], ...extra,
});
const track = (id: string, type: Track["type"], clips: Clip[], transitions: Track["transitions"] = []): Track => ({
  id, type, name: id, clips, transitions, locked: false, hidden: false, muted: false, solo: false,
});
const proj = (tracks: Track[], extra: Partial<Project> = {}): Project => ({
  id: "p", name: "p", createdAt: 0, modifiedAt: 0,
  settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 44100, channels: 2 },
  mediaLibrary: { items: [] }, timeline: { tracks, subtitles: [], duration: 0, markers: [] }, ...extra,
} as Project);

function nested(transitionOnMaster = false) {
  const built = buildSequenceCompounds(
    [
      track("track-video", "video", [clip("a", "track-video", 10, 4), clip("b", "track-video", 14, 4), clip("z", "track-video", 18, 3)],
        [{ id: "x", type: "crossfade", clipAId: "a", clipBId: "b", duration: 0.5, params: {} } as any]),
      track("track-narration", "audio", [
        clip("n", "track-narration", 10.5, 6, { fade: { fadeIn: 0.5, fadeOut: 1 }, keyframes: [{ id: "k", time: 2, property: "volume", value: 0.3, easing: "linear" } as any] }),
      ]),
    ],
    [{ name: "S", startTime: 10, endTime: 18 }],
    { idFor: () => "S" },
  );
  const tracks = built.tracks.map((t) => t.id === "track-video" && transitionOnMaster
    ? { ...t, transitions: [{ id: "y", type: "crossfade", clipAId: "inst-S", clipBId: "z", duration: 0.5, params: {} } as any] }
    : t);
  return proj(tracks, {
    compoundClips: built.compounds.map((c) => ({
      ...c,
      content: {
        ...c.content,
        tracks: [...c.content.tracks, track("track-captions", "text", [])],
        textClips: [{ id: "cap", trackId: "track-captions", startTime: 1, duration: 3, text: "hi there", words: [{ text: "hi", start: 0.2, end: 0.5 }, { text: "there", start: 0.6, end: 1 }] } as any],
      },
    })),
  });
}

describe("nested picture in realtime playback", () => {
  it("expands a nest into its inner clips at master time, keeping its cuts' transitions", () => {
    const p = nested();
    const tracks = expandCompoundPictures(p);
    const inner = tracks.find((t) => t.id === "track-video::track-video")!;
    expect(inner.clips.map((c) => [c.id, c.startTime, c.duration])).toEqual([
      ["inst-S::a", 10, 4], ["inst-S::b", 14, 4],
    ]);
    expect(inner.transitions.map((x) => [x.clipAId, x.clipBId])).toEqual([["inst-S::a", "inst-S::b"]]);
    // The host track keeps everything that was not a nest.
    expect(tracks.find((t) => t.id === "track-video")!.clips.map((c) => c.id)).toEqual(["z"]);
    // Inner picture sits ABOVE (before) the host track.
    expect(tracks.findIndex((t) => t.id === "track-video::track-video")).toBeLessThan(tracks.findIndex((t) => t.id === "track-video"));
  });

  it("respects the instance's in/out (trimmed head and tail)", () => {
    const p = nested();
    const inst = p.timeline.tracks[0]!.clips.find((c) => c.id === "inst-S")!;
    const trimmed = { ...p, timeline: { ...p.timeline, tracks: p.timeline.tracks.map((t) => t.id === "track-video"
      ? { ...t, clips: t.clips.map((c) => c.id === inst.id ? { ...c, startTime: 10, inPoint: 1, duration: 5, outPoint: 6 } : c) } : t) } };
    const inner = expandCompoundPictures(trimmed).find((t) => t.id === "track-video::track-video")!;
    expect(inner.clips.map((c) => [c.id, c.startTime, c.duration, c.inPoint])).toEqual([
      ["inst-S::a", 10, 3, 1], ["inst-S::b", 13, 2, 0],
    ]);
  });

  it("leaves a nest that a master transition blends whole (engine renders it)", () => {
    const tracks = expandCompoundPictures(nested(true));
    expect(tracks.find((t) => t.id === "track-video")!.clips.map((c) => c.id)).toContain("inst-S");
  });

  it("leaves a nest with a speed of its own whole, and one that cuts into a retimed clip", () => {
    const p = nested(), edit = (id: string, change: Partial<Clip>, from = p): Project => ({
      ...from,
      timeline: { ...from.timeline, tracks: from.timeline.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => c.id === id ? { ...c, ...change } : c) })) },
      compoundClips: from.compoundClips!.map((c) => ({ ...c, content: { ...c.content, tracks: c.content.tracks.map((t) => ({ ...t, clips: t.clips.map((x) => x.id === id ? { ...x, ...change } : x) })) } })),
    });
    const whole = (q: Project) => expandCompoundPictures(q).some((t) => t.clips.some((c) => c.id === "inst-S"));
    expect([whole(p), whole(edit("inst-S", { speed: 2 })), whole(edit("inst-S", { reversed: true }))]).toEqual([false, true, true]);
    const fast = edit("a", { speed: 2 });
    expect([whole(fast), whole(edit("inst-S", { inPoint: 1 }, fast)), whole(edit("inst-S", { inPoint: 1 }))]).toEqual([false, true, false]);
  });

  it("knows the speed of a clip by the name it has when spread out", () => {
    const speeds = getSpeedEngine();
    speeds.setClipSpeed("a", 2, 8);
    expect(speeds.getSourceTimeAtPlaybackTime("inst-S::a", 1.5)).toBe(3);
    speeds.removeClip("a");
  });

  it("is memoised per edit — same object back while nothing changed", () => {
    const p = nested();
    expect(expandCompoundPictures(p)).toBe(expandCompoundPictures(p));
  });
});

describe("nested captions", () => {
  it("places captions inside a nest on the master clock, words still clip-relative", () => {
    const o = expandCompoundOverlays(nested());
    expect(o.textClips.map((t) => [t.id, t.startTime, t.duration])).toEqual([["inst-S::cap", 11, 3]]);
    expect(o.textClips[0].words[0]).toEqual({ text: "hi", start: 0.2, end: 0.5 });
  });

  it("shifts word timing when the nest's head trims into a caption", () => {
    const p = nested();
    const trimmed = { ...p, timeline: { ...p.timeline, tracks: p.timeline.tracks.map((t) => t.id === "track-video"
      ? { ...t, clips: t.clips.map((c) => c.id === "inst-S" ? { ...c, inPoint: 1.5, duration: 6.5 } : c) } : t) } };
    const cap = expandCompoundOverlays(trimmed).textClips[0];
    expect([cap.startTime, cap.duration]).toEqual([10, 2.5]);
    expect(cap.words[1].start).toBeCloseTo(0.1);
    expect(cap.words[1].end).toBeCloseTo(0.5);
  });
});

describe("nested sound", () => {
  it("keeps fades and the volume line, re-timed when the nest trims the clip's head", () => {
    const p = nested();
    const trimmed = { ...p, timeline: { ...p.timeline, tracks: p.timeline.tracks.map((t) => t.id === "track-video"
      ? { ...t, clips: t.clips.map((c) => c.id === "inst-S" ? { ...c, inPoint: 1.5, duration: 6.5 } : c) } : t) } };
    const n = flattenCompoundAudio(trimmed).tracks.flatMap((t) => t.clips).find((c) => c.id === "inst-S::n")!;
    expect(n.startTime).toBe(10);
    expect(n.inPoint).toBe(1);
    expect(n.fade).toEqual({ fadeIn: 0, fadeOut: 1 });      // head cut → fade-in gone
    expect(n.keyframes![0]!.time).toBe(1);                   // 2s into the clip → 1s after the cut

    const whole = flattenCompoundAudio(p).tracks.flatMap((t) => t.clips).find((c) => c.id === "inst-S::n")!;
    expect(whole.fade).toEqual({ fadeIn: 0.5, fadeOut: 1 });
    expect(whole.keyframes![0]!.time).toBe(2);
    expect(whole.startTime).toBe(10.5);
  });
});
