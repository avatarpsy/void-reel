import { describe, it, expect, beforeEach } from "vitest";
import { buildSequenceCompounds, type Clip, type Project, type Track } from "@openreel/core";
import { useProjectStore, projectSnapshotForSave } from "./project-store";
import { mergeSavedArrangement } from "../services/voidspace-loader";
import { inSequenceOfClip, sequenceOfClip } from "../services/sequence-context";

/**
 * Nested sequences open as timeline tabs (Premiere). These pin the contract:
 * edit inside with the ordinary tools, come back out, and the save, the undo
 * stack and a Firestore rebuild all agree on what the film now is.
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

function film(): Project {
  const flat = [
    track("track-video", "video", [clip("v1", "track-video", 0, 4), clip("v2", "track-video", 4, 3), clip("v3", "track-video", 7, 5)]),
    track("track-narration", "audio", [clip("n1", "track-narration", 0.5, 3), clip("n2", "track-narration", 4, 2)]),
  ];
  const built = buildSequenceCompounds(flat, [{ name: "3. Your creative engine", startTime: 0, endTime: 7 }], {
    idFor: () => "seq-A",
  });
  return {
    id: "p-seq", name: "Workshop", createdAt: 0, modifiedAt: 0,
    settings: { width: 1920, height: 1080, frameRate: 30, sampleRate: 44100, channels: 2 },
    mediaLibrary: { items: [] },
    timeline: { tracks: built.tracks, subtitles: [], duration: 12, markers: [] },
    compoundClips: built.compounds,
  } as Project;
}

const s = () => useProjectStore.getState();
const ids = () => s().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id));
const innerClip = (p: Project, id: string) =>
  p.compoundClips!.find((c) => c.id === "seq-A")!.content.tracks.flatMap((t) => t.clips).find((c) => c.id === id)!;

describe("sequence tabs: enter, edit, exit", () => {
  beforeEach(() => s().loadProject(film()));

  it("opens a sequence as a tab and closes back to the master", () => {
    expect(ids()).toEqual(["inst-seq-A", "v3"]);
    expect(s().openSequence("seq-A")).toBe(true);
    expect(s().sequenceTabs).toEqual(["seq-A"]);
    expect(ids()).toEqual(["v1", "v2", "n1", "n2"]);
    s().closeSequenceTab("seq-A");
    expect(s().sequenceTabs).toEqual([]);
    expect(s().sequenceFrame).toBeNull();
    expect(ids()).toEqual(["inst-seq-A", "v3"]);
  });

  it("edits inside persist into the compound; the instance keeps its in/out", async () => {
    s().openSequence("seq-A");
    expect((await s().moveClip("n2", 4.5)).success).toBe(true);
    expect((await s().trimClip("v2", 0, 5)).success).toBe(true);
    s().openSequence(null);
    const p = s().project;
    expect(innerClip(p, "n2").startTime).toBe(4.5);
    expect(innerClip(p, "v2").duration).toBe(5);
    expect(p.compoundClips![0]!.content.duration).toBe(9);
    const inst = p.timeline.tracks[0]!.clips.find((c) => c.id === "inst-seq-A")!;
    expect([inst.startTime, inst.duration]).toEqual([0, 7]);
    expect(p.timeline.tracks[0]!.clips.find((c) => c.id === "v3")!.startTime).toBe(7);
  });

  it("undo after leaving the sequence reopens it and undoes there; redo too", async () => {
    s().openSequence("seq-A");
    await s().moveClip("n2", 5);
    s().openSequence(null);
    expect(innerClip(s().getCanonicalProject(), "n2").startTime).toBe(5);

    await s().undo();
    expect(s().sequenceFrame?.compoundId).toBe("seq-A");
    expect(innerClip(s().getCanonicalProject(), "n2").startTime).toBe(4);

    s().openSequence(null);
    await s().redo();
    expect(s().sequenceFrame?.compoundId).toBe("seq-A");
    expect(innerClip(s().getCanonicalProject(), "n2").startTime).toBe(5);
  });

  it("the save is always the master, with the open sequence folded in", async () => {
    s().openSequence("seq-A");
    await s().moveClip("n1", 1);
    const saved = projectSnapshotForSave();
    expect(saved.timeline.tracks[0]!.clips.map((c) => c.id)).toEqual(["inst-seq-A", "v3"]);
    expect(innerClip(saved, "n1").startTime).toBe(1);
    // The person's tab is untouched by saving.
    expect(s().sequenceFrame?.compoundId).toBe("seq-A");
  });

  it("round-trips through a reload and a Firestore rebuild without losing inner edits", async () => {
    s().openSequence("seq-A");
    await s().moveClip("n1", 1.25);
    const saved = JSON.parse(JSON.stringify(projectSnapshotForSave())) as Project;

    // Reload from the save.
    s().loadProject(saved);
    expect(s().sequenceFrame).toBeNull();
    expect(innerClip(s().project, "n1").startTime).toBe(1.25);

    // The loader rebuilds from scene docs on every tick: the fresh build has
    // the board's original timing; the saved arrangement must win.
    const merged = mergeSavedArrangement(film(), saved);
    expect(innerClip(merged, "n1").startTime).toBe(1.25);
    expect(merged.compoundClips!.length).toBe(1);
    expect(merged.timeline.tracks.flatMap((t) => t.clips).filter((c) => c.id === "inst-seq-A")).toHaveLength(1);
  });

  it("Nest… wraps a selection in one undoable step", async () => {
    const id = s().nestClipsAsSequence(["v3"], "Outro")!;
    expect(id).toBeTruthy();
    expect(ids()).toEqual(["inst-seq-A", `inst-${id}`]);
    expect(s().project.compoundClips!.map((c) => c.name)).toContain("Outro");
    await s().undo();
    expect(ids()).toEqual(["inst-seq-A", "v3"]);
    expect(s().project.compoundClips!.length).toBe(1);
    await s().redo();
    expect(ids()).toEqual(["inst-seq-A", `inst-${id}`]);
  });

  it("an edit addressed by clip id runs inside its sequence without moving the person's tab", async () => {
    expect(sequenceOfClip("n2")).toBe("seq-A");
    expect(sequenceOfClip("v3")).toBeNull();
    await inSequenceOfClip("n2", () => s().moveClip("n2", 4.75));
    expect(s().sequenceFrame).toBeNull();
    expect(s().sequenceTabs).toEqual([]);
    expect(innerClip(s().project, "n2").startTime).toBe(4.75);
  });

  it("inserts another project as ONE nested sequence: plays, saves, reloads, undoes", async () => {
    const other: Project = {
      ...film(),
      id: "other", name: "Episode 2 intro", compoundClips: [],
      mediaLibrary: { items: [{ id: "m-x", name: "x", type: "video", originalUrl: "https://x/x.mp4" } as any] },
      timeline: {
        tracks: [
          track("track-video", "video", [clip("x1", "track-video", 0, 5)]),
          track("track-narration", "audio", [clip("xn", "track-narration", 1, 3)]),
        ],
        subtitles: [], duration: 5, markers: [],
      },
    };
    const id = (await s().insertProjectAsSequence(other, { startTime: "end" }))!;
    expect(id).toBeTruthy();
    const p = s().project;
    const inst = p.timeline.tracks[0]!.clips.find((c) => c.id === `inst-${id}`)!;
    expect(inst.startTime).toBe(12); // appended after the master's last clip
    expect(inst.duration).toBe(5);
    expect(p.timeline.duration).toBeGreaterThanOrEqual(17);
    const comp = p.compoundClips!.find((c) => c.id === id)!;
    expect(comp.name).toBe("Episode 2 intro");
    expect(comp.content.tracks.flatMap((t) => t.clips).map((c) => c.id)).toEqual([`${id}-x1`, `${id}-xn`]);
    expect(p.mediaLibrary.items.some((m) => m.id === "m-x")).toBe(true);

    // Survives a save + reload.
    const saved = JSON.parse(JSON.stringify(projectSnapshotForSave())) as Project;
    s().loadProject(saved);
    expect(s().project.compoundClips!.some((c) => c.id === id && c.name === "Episode 2 intro")).toBe(true);
    expect(sequenceOfClip(`${id}-xn`)).toBe(id);

    // One undo removes it again (fresh history after reload, so redo it first).
    s().loadProject(film());
    await s().insertProjectAsSequence(other);
    await s().undo();
    expect(ids()).toEqual(["inst-seq-A", "v3"]);
  });

  it("captions inside a sequence: loaded into the title engine when opened, edits saved back", async () => {
    const f = film();
    const cap = { id: "cap-in", trackId: "track-captions", startTime: 1, duration: 2, text: "Inside", style: { fontFamily: "Inter", fontSize: 40, fontWeight: "bold", fontStyle: "normal", color: "#fff", textAlign: "center", verticalAlign: "middle", lineHeight: 1.2, letterSpacing: 0 }, transform: { position: { x: 0.5, y: 0.8 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, keyframes: [] } as any;
    const outer = { ...cap, id: "cap-out", text: "Outside", startTime: 6 };
    const comp = f.compoundClips![0]!;
    s().loadProject({
      ...f,
      textClips: [outer],
      compoundClips: [{ ...comp, content: { ...comp.content, tracks: [...comp.content.tracks, track("track-captions", "text", [])], textClips: [cap] } }],
    });
    expect(s().getAllTextClips().map((t) => t.id)).toEqual(["cap-out"]);
    s().openSequence("seq-A");
    expect(s().getAllTextClips().map((t) => t.id)).toEqual(["cap-in"]);
    await s().updateTextClip("cap-in", { text: "Inside, edited" } as any);
    s().openSequence(null);
    expect(s().getAllTextClips().map((t) => t.id)).toEqual(["cap-out"]);
    const inner = s().project.compoundClips![0]!.content.textClips!;
    expect(inner.map((t: any) => t.text)).toEqual(["Inside, edited"]);
    // The save keeps both where they belong.
    const saved = projectSnapshotForSave();
    expect(saved.textClips!.map((t) => t.id)).toEqual(["cap-out"]);
    expect(saved.compoundClips![0]!.content.textClips!.map((t: any) => t.id)).toEqual(["cap-in"]);
  });

  it("each tab keeps its own zoom; a sequence opens fitted", async () => {
    const { useTimelineStore } = await import("./timeline-store");
    const tl = () => useTimelineStore.getState();
    tl().setViewportDimensions(1200, 300);
    tl().setContentDuration(12);
    tl().setZoom(120);
    s().openSequence("seq-A");
    const fitted = tl().pixelsPerSecond;
    expect(7 * fitted).toBeLessThanOrEqual(1200 - 128); // whole 7s sequence in view
    tl().setZoom(300);
    s().openSequence(null);
    expect(tl().pixelsPerSecond).toBe(120);
    s().openSequence("seq-A");
    expect(tl().pixelsPerSecond).toBe(300);
  });
});
