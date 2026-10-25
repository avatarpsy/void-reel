import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@openreel/core", () => ({ setHostMediaFetcher: () => {}, setHostMediaSource: () => {} }));

import { holdForPlayhead, scheduleJob, setPlaybackHint, _resetScheduler, _schedulerState, type JobHint } from "./media-fetch-scheduler";

const started: string[] = [];
const resolvers = new Map<string, () => void>();
const job = (key: string, hint: JobHint) =>
  void scheduleJob(key, hint, () => { started.push(key); return new Promise<string>((r) => resolvers.set(key, () => r(key))); });
const flush = () => new Promise((r) => setTimeout(r, 0));
const finish = async (key: string) => { resolvers.get(key)!(); await flush(); await flush(); };

describe("media read queue · nearest the playhead first", () => {
  beforeEach(() => { _resetScheduler(); started.length = 0; resolvers.clear(); });

  it("runs at most 3 reads and picks the nearest next", async () => {
    setPlaybackHint(100, true);
    for (const [k, at] of [["a", 500], ["b", 300], ["c", 400], ["d", 105], ["e", 110], ["f", 200]] as const) job(k, { kind: "play", at });
    await flush();
    expect(started).toEqual(["a", "b", "c"]); // first three take the free slots
    await finish("a");
    expect(started[3]).toBe("d");
    await finish("b");
    expect(started[4]).toBe("e");
  });

  it("re-ranks after a seek", async () => {
    setPlaybackHint(0, true);
    for (const k of ["x1", "x2", "x3"]) job(k, { kind: "play", at: 1 });
    job("near0", { kind: "play", at: 5 });
    job("near900", { kind: "play", at: 905 });
    await flush();
    setPlaybackHint(900, true);
    await finish("x1");
    expect(started[3]).toBe("near900");
  });

  it("does not start thumbnails while playing, and resumes on pause", async () => {
    setPlaybackHint(0, true);
    job("t", { kind: "thumb", at: 0 });
    await flush();
    expect(started).toEqual([]);
    setPlaybackHint(0, false);
    await flush();
    expect(started).toEqual(["t"]);
  });

  it("runs each key once and upgrades a queued thumb to play", async () => {
    setPlaybackHint(0, true);
    for (const k of ["b1", "b2", "b3"]) job(k, { kind: "play", at: 0 });
    job("q", { kind: "thumb", at: 50 });
    job("q", { kind: "play", at: 50 });
    job("r", { kind: "prefetch", at: 40 });
    await flush();
    expect(_schedulerState().queued.find((r) => r.key === "q")!.kind).toBe("play");
    await finish("b1");
    expect(started[3]).toBe("r"); // prefetch at 40 (40.5) beats play at 50
    await finish("b2");
    expect(started.filter((k) => k === "q").length).toBe(1);
  });
});

describe("media read queue · sound first", () => {
  beforeEach(() => { _resetScheduler(); started.length = 0; resolvers.clear(); });

  it("sound at the playhead jumps ahead of pictures and uses the spare slot", async () => {
    setPlaybackHint(0, true);
    for (const k of ["v1", "v2", "v3", "v4"]) job(k, { kind: "play", at: 0.1 });
    job("n1", { kind: "play", at: 0.3, audible: true });
    await flush();
    expect(started).toEqual(["v1", "v2", "v3", "n1"]);
    expect(_schedulerState().active).toBe(4);
  });

  it("far-off sound does not take the spare slot", async () => {
    setPlaybackHint(0, true);
    for (const k of ["v1", "v2", "v3"]) job(k, { kind: "play", at: 0 });
    job("far", { kind: "play", at: 60, audible: true });
    await flush();
    expect(started).toEqual(["v1", "v2", "v3"]);
  });
});

describe("the frame under a paused playhead comes first", () => {
  beforeEach(() => { _resetScheduler(); started.length = 0; resolvers.clear(); });

  it("holds thumbnails back while a paused frame streams outside the queue", async () => {
    setPlaybackHint(0, false);
    let release!: () => void;
    const held = holdForPlayhead(new Promise<void>((r) => { release = r; }));
    job("thumb1", { kind: "thumb", at: 0 });
    job("pre1", { kind: "prefetch", at: 3 });
    job("pre2", { kind: "prefetch", at: 4 });
    await flush();
    expect(started).toEqual(["pre1"]); // one prefetch at a time, no thumbnails
    release();
    await held;
    await flush();
    expect(started).toContain("thumb1");
  });
});
