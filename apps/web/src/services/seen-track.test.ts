import { beforeEach, describe, expect, it } from "vitest";
import type { Project } from "@openreel/core";
import { useProjectStore } from "../stores/project-store";
import { coverOf, trackSeenAt } from "./seen-track";

const st = () => useProjectStore.getState();
const track = (id: string, type: string, clips: Array<[string, number, number]> = [], more = {}) => ({
  id, type, name: id, locked: false, hidden: false, muted: false, solo: false, transitions: [],
  clips: clips.map(([cid, startTime, duration]) => ({ id: cid, trackId: id, mediaId: "m", startTime, duration, effects: [], keyframes: [] })), ...more,
});
const set = (...tracks: unknown[]) => {
  st().createNewProject();
  const p = st().project;
  useProjectStore.setState({ project: { ...p, timeline: { ...p.timeline, tracks } } as unknown as Project });
};
const order = () => st().project.timeline.tracks.map((t) => t.id);

describe("a picture that is added is seen", () => {
  beforeEach(() => set(track("v", "video", [["a", 0, 5]])));

  it("makes an image track above the video that is playing", async () => {
    const id = await trackSeenAt("image", 1, 3);
    expect(order()).toEqual([id, "v"]);
  });

  it("does not use a free track that lies under the video", async () => {
    set(track("v", "video", [["a", 0, 5]]), track("i", "image"));
    const id = await trackSeenAt("image", 1, 3);
    expect(id).not.toBe("i");
    expect(order()).toEqual([id, "v", "i"]);
  });

  it("uses that track where no video plays, and one above where it can", async () => {
    set(track("top", "image"), track("v", "video", [["a", 0, 5]]), track("i", "image"));
    expect(await trackSeenAt("image", 1, 3)).toBe("top");
    set(track("v", "video", [["a", 0, 5]]), track("i", "image"));
    expect(await trackSeenAt("image", 5, 8)).toBe("i");
    expect(order()).toEqual(["v", "i"]);
  });

  it("goes over a picture on its own kind of track, and skips locked and hidden ones", async () => {
    set(track("lock", "video", [], { locked: true }), track("hid", "video", [], { hidden: true }), track("v", "video", [["a", 0, 5]]), track("v2", "video"));
    const id = await trackSeenAt("video", 1, 3);
    expect(order()).toEqual(["lock", "hid", id, "v", "v2"]);
  });

  it("says what lies over a clip", () => {
    set(track("logo", "image", [["l", 2, 2]]), track("away", "image", [["x", 9, 1]]), track("v", "video", [["a", 0, 5]]));
    expect(coverOf("a")).toEqual([{ clipId: "l", trackId: "logo", trackName: "logo", from: 2, to: 4 }]);
    expect(coverOf("l")).toEqual([]);
  });

  const over = () => Object.fromEntries(st().project.timeline.tracks.map((t) => [t.id, !!t.overGraphics]));
  it("puts a picture over a graphic when its row is moved above it, and undo puts it back", async () => {
    set(track("card", "graphics"), track("art", "image", [["l", 0, 5]]), track("v", "video", [["a", 0, 5]]));
    await st().reorderTrack("art", 0);
    expect([order(), over()]).toEqual([["art", "card", "v"], { art: true, card: false, v: false }]);
    await st().undo();
    expect([order(), over()]).toEqual([["card", "art", "v"], { art: false, card: false, v: false }]);
  });

  it("does the same when the graphic is moved under it, or when it is asked for the row it has", async () => {
    set(track("card", "graphics"), track("art", "image", [["l", 0, 5]]), track("v", "video", [["a", 0, 5]]));
    await st().reorderTrack("card", 1);
    expect(over()).toEqual({ art: true, card: false, v: false });
    set(track("art", "image", [["l", 0, 5]]), track("card", "graphics"), track("v", "video", [["a", 0, 5]]));
    await st().reorderTrack("v", 2);
    expect(over()).toEqual({ art: false, card: false, v: false });
    await st().reorderTrack("art", 0);
    expect(over()).toEqual({ art: true, card: false, v: false });
  });
});
