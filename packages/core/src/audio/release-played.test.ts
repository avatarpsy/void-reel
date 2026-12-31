import { describe, expect, it } from "vitest";
import { AudioEngine } from "./audio-engine";

const clip = (mediaId: string, startTime: number, duration: number) => ({ mediaId, startTime, duration });

describe("sound an export has passed", () => {
  const project: any = { timeline: { tracks: [{ clips: [clip("one", 0, 5), clip("two", 5, 5), clip("again", 0, 2), clip("again", 90, 2)] }, { clips: [clip("music", 0, 300)] }] } };
  const held = (p: any, time: number) => {
    const engine: any = new AudioEngine();
    const closed: string[] = [];
    for (const k of ["one", "two", "two:1", "again"]) engine.mediaBuffers.set(k, {});
    for (const k of ["music:0", "one:0"]) engine.openTracks.set(k, { close: () => closed.push(k) });
    engine.releasePlayed(p, time);
    return [[...engine.mediaBuffers.keys()], [...engine.openTracks.keys()], closed];
  };
  it("is let go; what is still to come is kept", () => {
    expect(held(project, 7)).toEqual([["two", "two:1", "again"], ["music:0"], ["one:0"]]);
    expect(held(project, 60)).toEqual([["again"], ["music:0"], ["one:0"]]);
  });
  it("is kept where sequences are nested", () => {
    expect(held({ ...project, compoundClips: [{}] }, 60)[0]).toHaveLength(4);
  });
});
