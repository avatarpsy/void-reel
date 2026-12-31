import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clipsOf, lightUp, namedClips, touchedClips, TOUCH_MS, useAgentTouch } from "./agent-touch";

const clip = (id: string, startTime: number, more = {}) => ({ id, startTime, duration: 2, trackId: "v1", ...more });
const project = (clips: any[], textClips: any[] = []) => clipsOf({ timeline: { tracks: [{ clips }] }, textClips });

describe("touchedClips", () => {
  const a = clip("a", 0), b = clip("b", 2), c = clip("c", 4);

  it("nothing changed, or the same clip copied, lights nothing", () => {
    expect(touchedClips(project([a, b]), project([{ ...a }, b]))).toEqual([]);
  });
  it("a new clip, a changed clip and a new text", () => {
    expect(touchedClips(project([a, b]), project([a, { ...b, duration: 1 }, c], [clip("t", 0, { text: "Hi" })]))).toEqual(["b", "c", "t"]);
  });
  it("a trim that slides the rest along lights the trimmed clip only", () => {
    expect(touchedClips(project([a, b, c]), project([{ ...a, duration: 1 }, { ...b, startTime: 1 }, { ...c, startTime: 3 }]))).toEqual(["a"]);
  });
  it("a removed clip that slides the rest along lights nothing", () => {
    expect(touchedClips(project([a, b, c]), project([{ ...b, startTime: 0 }, { ...c, startTime: 2 }]))).toEqual([]);
  });
  it("a moved clip: the one named, or the only one", () => {
    expect(touchedClips(project([a, b, c]), project([a, { ...b, startTime: 8 }, c]))).toEqual(["b"]);
    expect(touchedClips(project([a, b, c]), project([{ ...a, startTime: 4 }, { ...b, startTime: 0 }, { ...c, startTime: 2 }]), ["a"])).toEqual(["a"]);
  });
  it("reads the clip names our messages use", () => {
    expect(namedClips({ clipId: "a", clipIds: ["b", 3] })).toEqual(["a", "b"]);
    expect(namedClips({})).toEqual([]);
  });
});

describe("lightUp", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.runAllTimers(); vi.useRealTimers(); });

  it("each clip goes dark on its own time, and a second edit keeps it lit", () => {
    lightUp(["a", "b"]);
    vi.advanceTimersByTime(TOUCH_MS - 600);
    lightUp(["b", "c"]);
    expect(useAgentTouch.getState().lit).toEqual({ a: 1, b: 2, c: 1 });
    vi.advanceTimersByTime(700);
    expect(useAgentTouch.getState().lit).toEqual({ b: 2, c: 1 });
    vi.advanceTimersByTime(TOUCH_MS);
    expect(useAgentTouch.getState().lit).toEqual({});
  });
});
