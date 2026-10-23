import { describe, it, expect, vi, beforeEach } from "vitest";

const started: string[] = [];
const resolvers = new Map<string, (b: Blob) => void>();
vi.mock("./voidspace-loader", () => ({
  fetchMediaBlob: (url: string) => { started.push(url); return new Promise<Blob>((r) => resolvers.set(url, r)); },
}));
vi.mock("./media-storage", () => ({ loadMediaBlobForProject: async () => null, saveMediaBlob: async () => {} }));
vi.mock("../stores/project-store", () => ({ useProjectStore: { getState: () => ({ project: { id: "p" }, setMediaBlob: () => {} }) } }));

import { fetchMediaBytes, setPlaybackHint, _resetScheduler, _schedulerState } from "./media-fetch-scheduler";

const item = (id: string) => ({ id, originalUrl: `u/${id}` });
const flush = () => new Promise((r) => setTimeout(r, 0));
const finish = async (id: string) => { resolvers.get(`u/${id}`)!(new Blob(["x"])); await flush(); await flush(); };

describe("media fetch scheduler · nearest the playhead first", () => {
  beforeEach(() => { _resetScheduler(); started.length = 0; resolvers.clear(); });

  it("runs at most 2 downloads and picks the nearest next", async () => {
    setPlaybackHint(100, true);
    for (const [id, at] of [["a", 500], ["b", 300], ["c", 110], ["d", 105], ["e", 200]] as const) void fetchMediaBytes(item(id), { kind: "play", at });
    await flush(); await flush();
    expect(started).toEqual(["u/a", "u/b"]); // the first two take the free slots
    await finish("a");
    expect(started[2]).toBe("u/d");
    await finish("b");
    expect(started[3]).toBe("u/c");
  });

  it("re-ranks after a seek", async () => {
    setPlaybackHint(0, true);
    void fetchMediaBytes(item("x1"), { kind: "play", at: 1 });
    void fetchMediaBytes(item("x2"), { kind: "play", at: 2 });
    for (const [id, at] of [["near0", 5], ["near900", 905]] as const) void fetchMediaBytes(item(id), { kind: "play", at });
    await flush(); await flush();
    setPlaybackHint(900, true);
    await finish("x1");
    expect(started[2]).toBe("u/near900");
  });

  it("does not start thumbnails while playing, and resumes on pause", async () => {
    setPlaybackHint(0, true);
    void fetchMediaBytes(item("t"), { kind: "thumb", at: 0 });
    await flush();
    expect(started).toEqual([]);
    setPlaybackHint(0, false);
    await flush();
    expect(started).toEqual(["u/t"]);
  });

  it("downloads each item once and upgrades a queued thumb to play", async () => {
    setPlaybackHint(0, true);
    void fetchMediaBytes(item("b1"), { kind: "play", at: 0 });
    void fetchMediaBytes(item("b2"), { kind: "play", at: 0 });
    void fetchMediaBytes(item("q"), { kind: "thumb", at: 50 });
    void fetchMediaBytes(item("q"), { kind: "play", at: 50 });
    void fetchMediaBytes(item("r"), { kind: "prefetch", at: 40 });
    await flush();
    expect(_schedulerState().queued.find((r) => r.id === "q")!.kind).toBe("play");
    await finish("b1");
    expect(started.filter((u) => u === "u/q").length).toBeLessThanOrEqual(1);
    expect(started[2]).toBe("u/r"); // prefetch at 40 (40.5) beats play at 50
  });
});

describe("media fetch scheduler · sound first", () => {
  beforeEach(() => { _resetScheduler(); started.length = 0; resolvers.clear(); });
  it("audio at the playhead jumps ahead of pictures and uses the spare slot", async () => {
    setPlaybackHint(0, true);
    void fetchMediaBytes(item("v1"), { kind: "play", at: 0 });
    void fetchMediaBytes(item("v2"), { kind: "play", at: 0.1 });
    void fetchMediaBytes(item("v3"), { kind: "play", at: 0.2 });
    void fetchMediaBytes(item("n1"), { kind: "play", at: 0.3, audible: true });
    await flush();
    expect(started).toEqual(["u/v1", "u/v2", "u/n1"]);
    expect(_schedulerState().active).toBe(3);
  });
  it("far-off audio does not take the spare slot", async () => {
    setPlaybackHint(0, true);
    void fetchMediaBytes(item("v1"), { kind: "play", at: 0 });
    void fetchMediaBytes(item("v2"), { kind: "play", at: 0 });
    void fetchMediaBytes(item("far"), { kind: "play", at: 60, audible: true });
    await flush();
    expect(started).toEqual(["u/v1", "u/v2"]);
  });
});
