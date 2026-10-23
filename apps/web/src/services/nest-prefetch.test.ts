import { describe, it, expect } from "vitest";
import { buildSequenceCompounds, type Clip, type Project, type Track } from "@openreel/core";
import { nestedMediaNear } from "./nest-prefetch";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const clip = (id: string, trackId: string, startTime: number, duration: number, mediaId: string): Clip => ({
  id, mediaId, trackId, startTime, duration, inPoint: 0, outPoint: duration,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const track = (id: string, type: Track["type"], clips: Clip[]): Track => ({ id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false });

describe("nested media prefetch · nearest first, bounded", () => {
  const v = Array.from({ length: 40 }, (_, i) => clip(`v${i}`, "track-video", i * 10, 10, `m${i}`));
  const n = Array.from({ length: 40 }, (_, i) => clip(`n${i}`, "track-narration", i * 10 + 0.3, 5, `a${i}`));
  const built = buildSequenceCompounds([track("track-video", "video", v), track("track-narration", "audio", n)],
    Array.from({ length: 4 }, (_, s) => ({ name: `S${s}`, startTime: s * 100, endTime: (s + 1) * 100 })), { idFor: (_s, i) => `S${i}` });
  const project = { timeline: { tracks: built.tracks, subtitles: [], duration: 400, markers: [] }, compoundClips: built.compounds, mediaLibrary: { items: [] } } as unknown as Project;

  it("starts with what is under the playhead, then what comes next", () => {
    const ids = nestedMediaNear(project, 205);
    expect(ids.slice(0, 2).sort()).toEqual(["a20", "m20"]);
    expect(ids.indexOf("m21")).toBeLessThan(ids.indexOf("m25"));
  });

  it("stays inside the window (5 s behind, 90 s ahead)", () => {
    const ids = nestedMediaNear(project, 205);
    expect(ids).not.toContain("m10");
    expect(ids).not.toContain("m35");
  });

  it("is empty for a film with no sequences", () => {
    expect(nestedMediaNear({ ...project, compoundClips: [] }, 0)).toEqual([]);
  });
});

describe("audio glitch regression · no audio-graph resets while playing", () => {
  it("the playback bridge holds project changes until playback stops", () => {
    const src = readFileSync(join(__dirname, "../bridges/playback-bridge.ts"), "utf8");
    expect(src).toMatch(/playbackState === "playing"\) \{\s*pending = project;\s*return;/);
  });

  it("play never waits on decoding all audio, only a short window", () => {
    const src = readFileSync(join(__dirname, "../components/editor/Preview.tsx"), "utf8");
    expect(src).toMatch(/preDecodeAudioWindow\(at - 2, at \+ 30\)/);
    expect(src).not.toMatch(/await Promise\.all\(jobs\);\s*\n\s*\}, \[getMediaItem, resolveMediaBlob\]\);/);
  });
});
