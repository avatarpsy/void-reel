import { describe, expect, it } from "vitest";
import { compareSections, groupMediaSections, sortSectionItems } from "./media-sections";

type Item = { name: string; category?: string; sceneNumber?: number; addedAt?: number; sourceFile?: { lastModified: number } };
const nameOf = (i: Item) => i.name;

describe("media sections", () => {
  it("puts Recordings first and Imported last", () => {
    const keys = ["Imported", "Music", "Zeta", "Recordings", "Scene Videos", "Alpha"];
    expect([...keys].sort(compareSections)).toEqual(["Recordings", "Scene Videos", "Music", "Alpha", "Zeta", "Imported"]);
  });

  it("sorts recordings newest first by addedAt, then file time, then name", () => {
    const items: Item[] = [
      { name: "Webcam_20261019T100000", addedAt: 100 },
      { name: "Phone take", addedAt: 300 },
      { name: "Screen_20261018T100000", sourceFile: { lastModified: 200 } },
      { name: "Webcam_20261001T100000" },
      { name: "Webcam_20261002T100000" },
    ];
    expect(sortSectionItems("Recordings", items, nameOf).map(nameOf)).toEqual([
      "Phone take",
      "Screen_20261018T100000",
      "Webcam_20261019T100000",
      "Webcam_20261002T100000",
      "Webcam_20261001T100000",
    ]);
  });

  it("keeps scene order for other sections", () => {
    const items: Item[] = [
      { name: "b", sceneNumber: 2 },
      { name: "z" },
      { name: "a", sceneNumber: 1 },
      { name: "c" },
    ];
    expect(sortSectionItems("Scene Videos", items, nameOf).map(nameOf)).toEqual(["a", "b", "c", "z"]);
  });

  it("groups uncategorised items under Imported", () => {
    const groups = groupMediaSections<Item>(
      [{ name: "x" }, { name: "take", category: "Recordings", addedAt: 1 }, { name: "song", category: "Music" }],
      nameOf,
    );
    expect(groups.map((g) => g.section)).toEqual(["Recordings", "Music", "Imported"]);
  });
});

describe("recentRecordings", () => {
  it("lists only Recordings, newest first, with a rounded duration", async () => {
    const { recentRecordings } = await import("./media-sections");
    const out = recentRecordings([
      { id: "a", name: "old", type: "video", category: "Recordings", addedAt: 1, metadata: { duration: 3.14159 } },
      { id: "b", name: "song", type: "audio", category: "Music" },
      { id: "c", name: "new", type: "video", category: "Recordings", addedAt: 5 },
    ]);
    expect(out).toEqual([
      { mediaId: "c", name: "new", kind: "video", durationSec: null, addedAt: 5 },
      { mediaId: "a", name: "old", kind: "video", durationSec: 3.1, addedAt: 1 },
    ]);
  });
});

describe("recentImports", () => {
  it("lists what the person imported (no category counts), newest first", async () => {
    const { recentImports } = await import("./media-sections");
    const out = recentImports([
      { id: "a", name: "clip.mp4", type: "video", addedAt: 2 },
      { id: "b", name: "take", type: "video", category: "Recordings", addedAt: 9 },
      { id: "c", name: "photo.jpg", type: "image", category: "Imported", addedAt: 7 },
    ]);
    expect(out.map((m) => m.mediaId)).toEqual(["c", "a"]);
  });
});
