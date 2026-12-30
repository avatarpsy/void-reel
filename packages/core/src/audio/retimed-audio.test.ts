import { beforeEach, describe, expect, it } from "vitest";
import { getSpeedEngine } from "../video/speed-engine";
import { isRetimed, renderRetimedAudio } from "./retimed-audio";

const RATE = 1000;
class FakeBuffer {
  sampleRate = RATE;
  data: Float32Array;
  numberOfChannels = 1;
  constructor(public length: number) { this.data = new Float32Array(length); }
  getChannelData() { return this.data; }
}
const context = { createBuffer: (_c: number, n: number) => new FakeBuffer(n) } as unknown as BaseAudioContext;
/** Every sample holds its own time in the file, so a result says where it was read from. */
const file = (seconds: number) => {
  const b = new FakeBuffer(seconds * RATE);
  for (let i = 0; i < b.length; i++) b.data[i] = i / RATE;
  return b as unknown as AudioBuffer;
};
const heard = (clip: Parameters<typeof renderRetimedAudio>[2], from?: number, len?: number) => {
  const d = renderRetimedAudio(context, file(10), clip, from, len).getChannelData(0);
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
