import { beforeEach, describe, expect, it, vi } from "vitest";
import { getSpeedEngine } from "../video/speed-engine";
import { flattenCompoundAudio } from "../timeline/flatten-compounds";
import type { Project } from "../types";
import { clipLevels, gainAt } from "./clip-levels";
import type { HeardClip } from "./heard-timeline";
import { isRetimed, renderRetimedAudio } from "./retimed-audio";

const RATE = 1000;
class FakeBuffer {
  sampleRate = RATE;
  data: Float32Array;
  numberOfChannels = 1;
  length: number;
  constructor(o: { length: number }) { this.length = o.length; this.data = new Float32Array(o.length); }
  getChannelData() { return this.data; }
}
vi.stubGlobal("AudioBuffer", FakeBuffer);
/** Every sample holds its own time in the file, so a result says where it was read from. */
const file = (seconds: number) => {
  const b = new FakeBuffer({ length: seconds * RATE });
  for (let i = 0; i < b.length; i++) b.data[i] = i / RATE;
  return b as unknown as AudioBuffer;
};
const heard = (clip: Parameters<typeof renderRetimedAudio>[1], from?: number, len?: number) => {
  const d = renderRetimedAudio(file(10), clip, from, len).getChannelData(0);
  return (t: number) => +d[Math.round(t * RATE)].toFixed(2);
};

describe("the sound of a retimed clip follows its picture", () => {
  beforeEach(() => getSpeedEngine().clear());

  it("2x plays the whole span, to the end of the clip", () => {
    const at = heard({ clipId: "a", inPoint: 1, duration: 2, speed: 2 });
    expect([at(0.5), at(1), at(1.9)]).toEqual([2, 3, 4.8]);
  });

  it("reversed starts at the out point", () => {
    const at = heard({ clipId: "a", inPoint: 1, duration: 4, reversed: true });
    expect([at(0.1), at(2), at(3.9)]).toEqual([4.9, 3, 1.1]);
  });

  it("starts part way in when the render range does", () => {
    expect(heard({ clipId: "a", inPoint: 0, duration: 4, speed: 2 }, 1, 1)(0)).toBe(2);
  });

  it("a ramp is read at exactly the source times the renderer draws", () => {
    const e = getSpeedEngine();
    e.initializeClip("a", 8);
    e.addSpeedKeyframe("a", 0, 1);
    e.addSpeedKeyframe("a", 4, 4);
    expect(isRetimed({ clipId: "a" })).toBe(true);
    const duration = e.getEffectiveDuration("a");
    const at = heard({ clipId: "a", inPoint: 0, duration });
    for (const t of [0.5, 1, 2, 2.5]) expect(at(t)).toBeCloseTo(e.getSourceTimeAtPlaybackTime("a", t), 1);
  });

  it("a freeze frame is silent and the sound carries on after it", () => {
    const e = getSpeedEngine();
    e.initializeClip("a", 4);
    e.createFreezeFrame("a", 1, 1, 1);
    const at = heard({ clipId: "a", inPoint: 0, duration: 5 });
    expect([at(0.5), at(1.5), at(2.5)]).toEqual([0.5, 0, 1.5]);
  });

  it("a ramp inside a sequence that is cut in two goes on where it was", () => {
    const e = getSpeedEngine();
    e.initializeClip("in", 8);
    e.addSpeedKeyframe("in", 0, 1);
    e.addSpeedKeyframe("in", 4, 4);
    const whole = e.getEffectiveDuration("in"), half = whole / 2;
    const place = { effects: [], keyframes: [], volume: 1, transitions: [] };
    const inner = { ...place, id: "in", mediaId: "m", startTime: 0, duration: whole, inPoint: 1, outPoint: 9 };
    const part = (id: string, inPoint: number) => ({ ...place, id, mediaId: "compound:s", startTime: inPoint, duration: half, inPoint, outPoint: inPoint + half });
    const track = (clips: unknown[]) => ({ id: "t", type: "video", clips, transitions: [] });
    const flat = flattenCompoundAudio({
      timeline: { tracks: [track([part("one", 0), part("two", half)])] },
      compoundClips: [{ id: "s", content: { tracks: [track([inner])], duration: whole } }],
    } as unknown as Project).tracks[0].clips as HeardClip[];
    expect(flat.map((c) => c.id)).toEqual(["one::in", "two::in"]);
    const [one, two] = flat.map((c) => heard({ ...c, clipId: c.id }));
    for (const t of [0.2, 0.8]) {
      expect(one(t)).toBeCloseTo(1 + e.getSourceTimeAtPlaybackTime("in", t), 1);
      expect(two(t)).toBeCloseTo(1 + e.getSourceTimeAtPlaybackTime("in", half + t), 1);
    }
  });

  it("a sequence with its own speed takes its sound along, levels and all", () => {
    const place = { effects: [], keyframes: [], volume: 1, transitions: [], mediaId: "m" };
    const inner = [
      { ...place, id: "a", startTime: 0, duration: 2, inPoint: 3, outPoint: 5, fade: { fadeIn: 1, fadeOut: 0 } },
      { ...place, id: "b", startTime: 2, duration: 2, inPoint: 6, outPoint: 10, speed: 2 },
    ];
    const track = (clips: unknown[]) => ({ id: "t", type: "video", clips, transitions: [] });
    const flat = (more: object) => flattenCompoundAudio({
      timeline: { tracks: [track([{ ...place, id: "s1", mediaId: "compound:s", startTime: 10, duration: 2, inPoint: 0, outPoint: 4, ...more }])] },
      compoundClips: [{ id: "s", content: { tracks: [track(inner)], duration: 4 } }],
    } as unknown as Project).tracks[0].clips as HeardClip[];
    const times = (c: HeardClip) => [c.startTime, c.duration].map((v) => +v.toFixed(3));
    const read = (c: HeardClip) => heard({ ...c, clipId: c.id });

    const [a, b] = flat({ speed: 2 });
    expect([times(a), times(b)]).toEqual([[10, 1], [11, 1]]);
    expect([read(a)(0.5), read(b)(0.5)]).toEqual([4, 8]);
    expect(gainAt(clipLevels(a), a.duration, 0.25)).toBeCloseTo(0.5, 2);
    expect(gainAt(clipLevels(a), a.duration, 0.8)).toBeCloseTo(1, 2);

    const [ra, rb] = flat({ duration: 4, reversed: true });
    expect([times(rb), times(ra)]).toEqual([[10, 2], [12, 2]]);
    expect([read(rb)(0.5), read(ra)(0.5)]).toEqual([9, 4.5]);
    expect(gainAt(clipLevels(ra), ra.duration, 1.5)).toBeCloseTo(0.5, 2);
  });

  it("a ramp backwards starts at the end", () => {
    const e = getSpeedEngine();
    e.initializeClip("a", 4);
    e.addSpeedKeyframe("a", 0, 1);
    e.addSpeedKeyframe("a", 4, 2);
    e.setReverse("a", true, 4);
    expect(e.getSourceTimeAtPlaybackTime("a", 0)).toBe(4);
    expect(e.getSourceTimeAtPlaybackTime("a", 99)).toBe(0);
  });
});
