import { describe, it, expect } from "vitest";
import { buildSequenceCompounds, expandCompoundPictures, flattenCompoundAudio, reconcileFreshSequences, type Clip, type Project, type Track } from "@openreel/core";
import { mergeSavedArrangement } from "./voidspace-loader";

/**
 * A 25-minute film: 10 screenplay sequences, 80 shots, 70 narration clips.
 * The loader rebuilds this on every Firestore tick and merges it over the
 * save, and the preview expands it per edit — all must stay cheap.
 */
const clip = (id: string, trackId: string, startTime: number, duration: number): Clip => ({
  id, mediaId: `m-${id}`, trackId, startTime, duration, inPoint: 0, outPoint: duration,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const track = (id: string, type: Track["type"], clips: Clip[]): Track => ({
  id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false,
});

function longFilm(): Project {
  const v: Clip[] = [], n: Clip[] = [], spans = [];
  let t = 0;
  for (let s = 0; s < 10; s++) {
    const s0 = t;
    for (let j = 0; j < 8; j++) {
      v.push(clip(`clip-video-s${s}j${j}`, "track-video", t, 18.75));
      if (j < 7) n.push(clip(`clip-narration-s${s}j${j}`, "track-narration", t + 0.3, 15));
      t += 18.75;
    }
    spans.push({ name: `Scene ${s + 1}`, startTime: s0, endTime: t });
  }
  const built = buildSequenceCompounds([track("track-video", "video", v), track("track-narration", "audio", n), track("track-music", "audio", [clip("music", "track-music", 0, t)])], spans, { idFor: (_s, i) => `seq-${i}` });
  return {
    id: "long", name: "long", createdAt: 0, modifiedAt: 0,
    settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 44100, channels: 2 },
    mediaLibrary: { items: [] },
    timeline: { tracks: built.tracks, subtitles: [], duration: t, markers: [] },
    compoundClips: built.compounds,
  } as Project;
}

const time = (fn: () => void, runs = 20) => {
  fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
};

describe("long nested film · costs stay small", () => {
  it("rebuild + reconcile + merge over a save (one Firestore tick)", () => {
    const saved = longFilm();
    const ms = time(() => {
      const fresh = longFilm();
      const r = reconcileFreshSequences(fresh, saved);
      const merged = mergeSavedArrangement(r, saved);
      expect(merged.compoundClips!.length).toBe(10);
    });
    console.log(`[perf] rebuild+reconcile+merge: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(50);
  });

  it("expanding pictures and flattening audio (once per edit)", () => {
    const p = longFilm();
    const pic = time(() => expandCompoundPictures({ ...p, timeline: { ...p.timeline, tracks: [...p.timeline.tracks] } }));
    const aud = time(() => flattenCompoundAudio(p));
    console.log(`[perf] expand pictures: ${pic.toFixed(3)} ms, flatten audio: ${aud.toFixed(3)} ms`);
    expect(pic).toBeLessThan(10);
    expect(aud).toBeLessThan(10);
    expect(expandCompoundPictures(p).filter((t) => t.type === "video").flatMap((t) => t.clips).length).toBe(80);
  });
});
