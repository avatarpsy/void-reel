import { describe, it, expect } from "vitest";
import type { Clip, Track } from "../types/timeline";
import type { Project } from "../types/project";
import {
  openSequenceView,
  foldSequenceView,
  locateClip,
  nestClips,
  reconcileFreshSequences,
  sequenceFromProject,
  compoundInstanceClip,
} from "./sequence-view";
import { buildSequenceCompounds } from "./sequence-compounds";
import { flattenCompoundAudio } from "./flatten-compounds";

const clip = (id: string, trackId: string, startTime: number, duration: number): Clip => ({
  id, mediaId: `m-${id}`, trackId, startTime, duration, inPoint: 0, outPoint: duration,
  effects: [], audioEffects: [],
  transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  volume: 1, keyframes: [],
});
const track = (id: string, type: Track["type"], clips: Clip[]): Track => ({
  id, type, name: id, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false,
});
const project = (tracks: Track[], extra: Partial<Project> = {}): Project => ({
  id: "p", name: "p", createdAt: 0, modifiedAt: 0,
  settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 44100, channels: 2 },
  mediaLibrary: { items: [] },
  timeline: { tracks, subtitles: [], duration: 0, markers: [] },
  ...extra,
} as Project);

/** Two shots + narration in one screenplay sequence, a third shot outside it. */
function boardFilm(): Project {
  const flat = [
    track("track-video", "video", [clip("v1", "track-video", 0, 4), clip("v2", "track-video", 4, 3), clip("v3", "track-video", 7, 5)]),
    track("track-narration", "audio", [clip("n1", "track-narration", 0.5, 3), clip("n2", "track-narration", 4, 2)]),
    track("track-music", "audio", [clip("mu", "track-music", 0, 12)]),
  ];
  const built = buildSequenceCompounds(flat, [{ name: "3. Your creative engine", startTime: 0, endTime: 7 }], {
    idFor: () => "seq-A",
  });
  return project(built.tracks, { compoundClips: built.compounds });
}

describe("opening a sequence as a timeline tab", () => {
  it("puts the sequence's own tracks on the timeline and keeps the master aside", () => {
    const p = boardFilm();
    const opened = openSequenceView(p, "seq-A", { textClips: [] })!;
    expect(opened.project.timeline.tracks.map((t) => t.id)).toEqual(["track-video", "track-narration"]);
    expect(opened.project.timeline.tracks[0]!.clips.map((c) => c.id)).toEqual(["v1", "v2"]);
    expect(opened.frame.masterTimeline).toBe(p.timeline);
    expect(openSequenceView(p, "nope", {})).toBeNull();
  });

  it("folds edits back into the compound; the master instance keeps its in/out (no ripple)", () => {
    const p = boardFilm();
    const opened = openSequenceView(p, "seq-A", {})!;
    // Edit inside: trim v2 from 3s to 5s.
    const tracks = opened.project.timeline.tracks.map((t) => ({
      ...t, clips: t.clips.map((c) => (c.id === "v2" ? { ...c, duration: 5, outPoint: 5 } : c)),
    }));
    const edited = { ...opened.project, timeline: { ...opened.project.timeline, tracks } };
    const { project: back } = foldSequenceView(edited, opened.frame, {});

    const comp = back.compoundClips!.find((c) => c.id === "seq-A")!;
    expect(comp.content.duration).toBe(9);
    expect(comp.content.clips.find((c) => c.id === "v2")!.duration).toBe(5);
    // The master is restored exactly; the instance and v3 are untouched.
    expect(back.timeline).toBe(p.timeline);
    const inst = back.timeline.tracks[0]!.clips.find((c) => c.id === "inst-seq-A")!;
    expect([inst.startTime, inst.duration, inst.outPoint]).toEqual([0, 7, 7]);
    expect(back.timeline.tracks[0]!.clips.find((c) => c.id === "v3")!.startTime).toBe(7);
  });

  it("carries overlays in and out: the master's titles are never mixed with the scene's", () => {
    const p = { ...boardFilm(), textClips: [{ id: "cap", trackId: "track-captions", startTime: 0, duration: 2 }] } as any;
    const opened = openSequenceView(p, "seq-A", { textClips: p.textClips })!;
    expect((opened.project as any).textClips).toEqual([]);
    const title = { id: "t1", trackId: "track-video", startTime: 1, duration: 1 };
    const { project: back } = foldSequenceView(opened.project, opened.frame, { textClips: [title] });
    expect((back as any).textClips.map((t: any) => t.id)).toEqual(["cap"]);
    expect(back.compoundClips![0]!.content.textClips).toEqual([title]);
  });

  it("an inner edit is heard on the master: audio flattens from the folded content", () => {
    const p = boardFilm();
    const opened = openSequenceView(p, "seq-A", {})!;
    const tracks = opened.project.timeline.tracks.map((t) => ({
      ...t, clips: t.clips.map((c) => (c.id === "n2" ? { ...c, volume: 0.25 } : c)),
    }));
    const { project: back } = foldSequenceView(
      { ...opened.project, timeline: { ...opened.project.timeline, tracks } }, opened.frame, {});
    const flat = flattenCompoundAudio(back);
    const n2 = flat.tracks.flatMap((t) => t.clips).find((c) => c.id.includes("n2"))!;
    expect(n2.volume).toBeCloseTo(0.25);
    expect(n2.startTime).toBeCloseTo(4);
  });

  it("locates a clip on the master or inside a sequence", () => {
    const p = boardFilm();
    expect(locateClip(p, "v3")!.compoundId).toBeNull();
    expect(locateClip(p, "n1")!.compoundId).toBe("seq-A");
    expect(locateClip(p, "zzz")).toBeNull();
  });
});

describe("Nest… (wrap a selection in a new sequence)", () => {
  it("moves the clips inside and leaves one instance where they began", () => {
    const p = project([
      track("track-video", "video", [clip("a", "track-video", 2, 3), clip("b", "track-video", 5, 2), clip("c", "track-video", 9, 1)]),
      track("track-narration", "audio", [clip("na", "track-narration", 2.5, 2)]),
    ]);
    const r = nestClips(p, ["a", "b", "na"], { id: "N", name: "Nested Sequence 1" })!;
    expect(r.instance.startTime).toBe(2);
    expect(r.instance.duration).toBe(5);
    expect(r.project.timeline.tracks[0]!.clips.map((c) => c.id)).toEqual(["inst-N", "c"]);
    expect(r.project.timeline.tracks[1]!.clips).toEqual([]);
    expect(r.compound.content.tracks.flatMap((t) => t.clips).map((c) => [c.id, c.startTime])).toEqual([
      ["a", 0], ["b", 3], ["na", 0.5],
    ]);
    expect(nestClips(p, ["none"], { id: "X", name: "x" })).toBeNull();
  });
});

describe("a rebuild never overwrites the editor's sequences", () => {
  it("keeps the editor's copy of a sequence it already has", () => {
    const current = boardFilm();
    const edited = {
      ...current,
      compoundClips: current.compoundClips!.map((c) => ({ ...c, name: "Renamed by me" })),
    };
    const fresh = boardFilm();
    const r = reconcileFreshSequences(fresh, edited);
    expect(r.compoundClips).toBeUndefined();
  });

  it("unwraps a rebuilt sequence whose shots the save holds FLAT — nothing added twice", () => {
    const flatSave = project([
      track("track-video", "video", [clip("v1", "track-video", 10, 4), clip("v2", "track-video", 14, 3), clip("v3", "track-video", 17, 5)]),
      track("track-narration", "audio", [clip("n1", "track-narration", 10.5, 3), clip("n2", "track-narration", 14, 2)]),
    ]);
    const r = reconcileFreshSequences(boardFilm(), flatSave);
    expect(r.compoundClips).toBeUndefined();
    const ids = r.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)).sort();
    expect(ids).toEqual(["mu", "n1", "n2", "v1", "v2", "v3"]);
  });

  it("passes a sequence neither side has seen straight through", () => {
    const r = reconcileFreshSequences(boardFilm(), project([]));
    expect(r.compoundClips!.map((c) => c.id)).toEqual(["seq-A"]);
  });
});

describe("another project as a nested sequence (a copy)", () => {
  const media = (id: string, url: string) => ({ id, name: id, type: "video", originalUrl: url, metadata: { duration: 9 } }) as any;

  it("copies every track and overlay in, prefixed, and reuses media the target already has", () => {
    const source = project(
      [
        track("track-video", "video", [clip("a", "track-video", 0, 3), clip("b", "track-video", 3, 4)]),
        track("track-narration", "audio", [clip("n", "track-narration", 0.5, 5)]),
      ],
      {
        name: "Episode 2",
        mediaLibrary: { items: [media("m-a", "https://x/a.mp4"), media("m-b", "https://x/b.mp4"), media("m-n", "https://x/n.mp3")] },
        textClips: [{ id: "cap", trackId: "track-captions", startTime: 6, duration: 2 }] as any,
      },
    );
    const target = project([track("track-video", "video", [clip("z", "track-video", 0, 2)])], {
      // Same file under the same id: reused. Different file under an id the
      // source also uses: the source's copy is renamed.
      mediaLibrary: { items: [media("m-a", "https://x/a.mp4"), media("m-b", "https://OTHER/b.mp4")] },
    });
    const r = sequenceFromProject(source, target, { id: "S", name: "Episode 2", prefix: "S-" });
    expect(r.compound.name).toBe("Episode 2");
    expect(r.compound.content.duration).toBe(8); // caption ends at 8
    const inner = r.compound.content.tracks.flatMap((t) => t.clips);
    expect(inner.map((c) => c.id)).toEqual(["S-a", "S-b", "S-n"]);
    expect(inner.map((c) => c.mediaId)).toEqual(["m-a", "S-m-b", "m-n"]);
    expect(r.media.map((m) => m.id).sort()).toEqual(["S-m-b", "m-n"]);
    expect(r.compound.content.textClips!.map((t: any) => t.id)).toEqual(["S-cap"]);
    // The source is untouched.
    expect(source.timeline.tracks[0]!.clips[0]!.id).toBe("a");
  });

  it("carries the source project's own sequences along, re-pointed", () => {
    const inner = buildSequenceCompounds(
      [track("track-video", "video", [clip("a", "track-video", 0, 2), clip("b", "track-video", 2, 2)])],
      [{ name: "Inner", startTime: 0, endTime: 4 }],
      { idFor: () => "X" },
    );
    const source = project(inner.tracks, { compoundClips: inner.compounds });
    const r = sequenceFromProject(source, project([]), { id: "S", name: "Src", prefix: "S-" });
    expect(r.extraCompounds.map((c) => c.id)).toEqual(["S-X"]);
    const inst = r.compound.content.tracks[0]!.clips[0]!;
    expect(inst.mediaId).toBe("compound:S-X");
    expect((inst.metadata as any).compoundClipId).toBe("S-X");
    expect(r.extraCompounds[0]!.content.tracks[0]!.clips.map((c) => c.id)).toEqual(["S-a", "S-b"]);
    const placed = compoundInstanceClip(r.compound, "track-video", 10);
    expect([placed.startTime, placed.duration, placed.outPoint]).toEqual([10, 4, 4]);
  });
});
