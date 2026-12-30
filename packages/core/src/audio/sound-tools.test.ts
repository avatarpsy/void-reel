import { describe, it, expect } from "vitest";
import { createLimiter, gate, limit } from "./dynamics";
import { reduceNoise } from "./noise-reduction";
import { clipLevels, gainAt, scheduleGain, type ClipLevels } from "./clip-levels";
import { MASTER_CEILING_DB, renderMaster } from "./master-bus";
import type { Project } from "../types/project";

const RATE = 44100;
const tone = (seconds: number, hz: number, level: number) =>
  Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => level * Math.sin((2 * Math.PI * hz * i) / RATE));
const rms = (d: Float32Array, from = 0, to = d.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += d[i] * d[i];
  return 10 * Math.log10(sum / (to - from) + 1e-20);
};
const peak = (d: Float32Array) => 20 * Math.log10(d.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
let seed = 1;
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

describe("noise reduction", () => {
  // Words of a second with a second between them, over hiss.
  const voice = tone(12, 300, 0.2).map((v, i) => (Math.floor(i / RATE) % 2 ? v : 0));
  const noisy = voice.map((v) => v + random() * 0.02);
  const at = (d: Float32Array, second: number) => rms(d, (second + 0.3) * RATE, (second + 0.7) * RATE);

  it("lowers the hiss clearly and leaves the voice at its level, in time", async () => {
    const [clean] = await reduceNoise([noisy], RATE, 1);
    expect(at(clean, 4) - at(noisy, 4)).toBeLessThan(-15);
    expect(Math.abs(at(clean, 5) - at(noisy, 5))).toBeLessThan(0.3);
    expect(clean.length).toBe(noisy.length);
    let same = 0, moved = 0;
    for (let i = 5.3 * RATE; i < 5.7 * RATE; i++) { same += clean[i] * voice[i]; moved += clean[i] * voice[i + 20]; }
    expect(same).toBeGreaterThan(moved);
  });

  it("does nothing at 0, and less at half than at full", async () => {
    const [none] = await reduceNoise([noisy], RATE, 0);
    const [half] = await reduceNoise([noisy], RATE, 0.5);
    const [full] = await reduceNoise([noisy], RATE, 1);
    expect(at(none, 4)).toBeCloseTo(at(noisy, 4), 1);
    expect(at(half, 4)).toBeGreaterThan(at(full, 4) + 3);
  });

  it("takes a clip shorter than one frame", async () => {
    const [out] = await reduceNoise([noisy.slice(0, 500)], RATE, 1);
    expect(out.length).toBe(500);
    expect(out.every(Number.isFinite)).toBe(true);
  });
});

describe("limiter", () => {
  it("holds every peak under the ceiling and leaves quiet sound as it is", () => {
    const [loud] = limit([tone(1, 440, 2)], RATE, -1);
    expect(peak(loud)).toBeLessThanOrEqual(-0.99);
    expect(peak(loud)).toBeGreaterThan(-1.5);
    const quiet = tone(1, 440, 0.5);
    expect(limit([quiet], RATE, -1)[0]).toEqual(quiet);
  });

  it("sounds the same however the sound is cut up", () => {
    const input = tone(1, 440, 1.5).map((v, i) => v * (0.3 + 0.7 * Math.abs(Math.sin(i / 9000))));
    const whole = new Float32Array(input.length);
    createLimiter(RATE, 1, -1.5).process([input], [whole]);
    const pieces = new Float32Array(input.length);
    const limiter = createLimiter(RATE, 1, -1.5);
    for (let i = 0; i < input.length; i += 128) limiter.process([input.subarray(i, i + 128)], [pieces.subarray(i, i + 128)]);
    expect(pieces).toEqual(whole);
  });

  it("runs from its own source text, as the preview's worklet does", () => {
    const again = new Function(`return ${createLimiter.toString()}`)() as typeof createLimiter;
    const out = new Float32Array(RATE);
    again(RATE, 1, -1).process([tone(1, 440, 2)], [out]);
    expect(peak(out)).toBeLessThanOrEqual(-0.99);
  });
});

describe("gate", () => {
  it("turns down what lies between the words, by the amount asked", () => {
    const d = tone(3, 300, 0.3).map((v, i) => (i < RATE || i >= 2 * RATE ? v : v * 0.01));
    const [out] = gate([d], RATE, { threshold: -40, reduction: 20, attack: 0.005, release: 0.1 });
    expect(rms(out, 1.5 * RATE, 1.9 * RATE) - rms(d, 1.5 * RATE, 1.9 * RATE)).toBeCloseTo(-20, 0);
    expect(rms(out, 2 * RATE, 2.1 * RATE)).toBeCloseTo(rms(d, 2 * RATE, 2.1 * RATE), 0);
  });
});

describe("clip levels", () => {
  const recorded = () => {
    const points: Array<[number, number]> = [];
    const param = {
      cancelScheduledValues: () => {},
      setValueAtTime: (v: number, t: number) => points.push([t, v]),
      linearRampToValueAtTime: (v: number, t: number) => points.push([t, v]),
    } as unknown as AudioParam;
    const at = (t: number) => {
      const i = points.findIndex((p) => p[0] >= t);
      if (i <= 0) return points[i < 0 ? points.length - 1 : 0][1];
      const [[t0, v0], [t1, v1]] = [points[i - 1], points[i]];
      return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
    };
    return { param, at };
  };
  const levels: ClipLevels = { volume: 1, automationVolume: [{ time: 2, value: 1 }, { time: 4, value: 0.2 }, { time: 18, value: 0.8 }], fadeIn: 1, fadeOut: 3 };

  it("gives one curve, whole or in 15 second pieces", () => {
    const [a, b] = [recorded(), recorded()];
    scheduleGain(a.param, levels, 20, 0, 15, 0);
    scheduleGain(b.param, levels, 20, 15, 20, 15);
    for (let t = 0; t <= 20; t += 0.05) expect((t < 15 ? a : b).at(t)).toBeCloseTo(gainAt(levels, 20, t), 1);
    expect(a.at(15)).toBeCloseTo(b.at(15), 6);
  });

  it("a muted clip is silent whatever its volume line says", () => {
    const line = [{ id: "k", time: 0, property: "volume", value: 1, easing: "linear" as const }];
    expect(gainAt(clipLevels({ volume: 1, effects: [], duration: 5, muted: true, keyframes: line }), 5, 1)).toBe(0);
  });
});

describe("the finished mix", () => {
  const engineFor = (mix: Float32Array) => ({
    renderAudio: async (_p: Project, start: number, seconds: number) => {
      const from = Math.round(start * RATE);
      const data = mix.slice(from, from + Math.round(seconds * RATE));
      return { buffer: { numberOfChannels: 1, length: data.length, sampleRate: RATE, duration: seconds, getChannelData: () => data } as unknown as AudioBuffer } as never;
    },
  });
  const run = async (mix: Float32Array, masterVolume?: number) => {
    const out: number[] = [];
    const project = { settings: { masterVolume } } as Project;
    for await (const piece of renderMaster(engineFor(mix), project, mix.length / RATE, 1)) out.push(...piece.getChannelData(0));
    return Float32Array.from(out);
  };

  it("is untouched, sample for sample, while it stays under the ceiling", async () => {
    const mix = tone(3.5, 440, 0.5);
    expect(await run(mix)).toEqual(mix);
  });

  it("obeys the saved master fader and never passes the ceiling", async () => {
    expect(rms(await run(tone(2, 440, 0.2), 0.5))).toBeCloseTo(rms(tone(2, 440, 0.1)), 1);
    const loud = await run(tone(3.5, 440, 1), 3);
    expect(loud.length).toBe(3.5 * RATE);
    expect(peak(loud)).toBeLessThanOrEqual(MASTER_CEILING_DB + 0.01);
  });
});
