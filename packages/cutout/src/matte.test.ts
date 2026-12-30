import { describe, expect, it } from "vitest";
import { Steady, jumpBetween, sight, tidy, type MatteFrame } from "./matte";

const W = 40, H = 60;
const block = (...boxes: Array<[number, number, number, number, number?]>) => {
  const a = new Uint8Array(W * H);
  for (const [x0, y0, x1, y1, v = 255] of boxes) for (let y = y0; y < y1; y++) a.fill(v, y * W + x0, y * W + x1);
  return a;
};
const picture = (steady: Steady, seed: number) => new Uint8ClampedArray(steady.sw * steady.sh * 4).fill(seed * 40);

describe("tidy", () => {
  it("drops specks and keeps a second real piece and the soft edge", () => {
    const a = block([4, 4, 20, 50, 20], [5, 5, 19, 49], [30, 10, 38, 50], [25, 2, 27, 4]);
    tidy(a, W, H);
    expect(a[3 * W + 26]).toBe(0);
    expect(a[20 * W + 32]).toBe(255);
    expect(a[20 * W + 4]).toBe(20);
  });
  it("keeps only the subject inside the chosen part, whole", () => {
    const a = block([2, 5, 16, 55], [24, 5, 38, 55]);
    tidy(a, W, H, block([20, 0, 34, 60]));
    expect(a[20 * W + 5]).toBe(0);
    expect(a[20 * W + 37]).toBe(255);
  });
});

describe("Steady", () => {
  const run = (pictures: number[], mattes: Uint8Array[]) => {
    const steady = new Steady(W, H), out: MatteFrame[] = [];
    mattes.forEach((alpha, i) => { const f = steady.push({ time: i, alpha, small: picture(steady, pictures[i]) }); if (f) out.push(f); });
    return [...out, ...steady.rest()];
  };
  const good = block([5, 5, 20, 50]), hole = block([5, 5, 20, 20], [5, 30, 20, 50]);
  it("gives every frame back once, in order", () => {
    for (const n of [1, 2, 3, 5, 9]) expect(run(Array(n).fill(0), Array(n).fill(good)).map((f) => f.time)).toEqual([...Array(n).keys()]);
  });
  it("mends a mistake of one frame where the picture stands still", () => {
    const out = run(Array(7).fill(0), [good, good, good, hole, good, good, good]);
    expect(out[3].alpha[25 * W + 10]).toBe(255);
  });
  it("leaves a moving picture alone", () => {
    const out = run([0, 1, 2, 3, 4, 5, 6], [good, good, good, hole, good, good, good]);
    expect(out[3].alpha[25 * W + 10]).toBe(0);
  });
});

it("jumpBetween tells another subject from one that moves", () => {
  const steady = new Steady(W, H), still = picture(steady, 0);
  const a = block([2, 5, 16, 55]), b = block([24, 5, 38, 55]);
  const f = (alpha: Uint8Array, small = still) => ({ time: 0, alpha, small });
  expect(jumpBetween(f(a), f(b), W, H, steady.sw, steady.sh)).toBeGreaterThan(0.9);
  expect(jumpBetween(f(a), f(b, picture(steady, 3)), W, H, steady.sw, steady.sh)).toBeLessThan(0.5);
  expect(jumpBetween(f(a), f(a), W, H, steady.sw, steady.sh)).toBe(0);
});

describe("sight", () => {
  it("names two people apart and a dark screen by its place, not a small gap", () => {
    const a = block([2, 10, 16, 58], [22, 10, 38, 58], [25, 15, 35, 45, 0], [6, 20, 8, 22, 0]);
    const { parts, holes } = sight(a, W, H);
    expect(parts).toHaveLength(2);
    expect(holes).toHaveLength(1);
    expect(holes[0].x).toBeCloseTo(0.75, 1);
    expect(holes[0].height).toBeCloseTo(0.5, 1);
  });
  it("takes a gap that is open at the edge of the picture for background", () => {
    expect(sight(block([0, 0, W, H], [10, 30, 30, H, 0]), W, H).holes).toEqual([]);
  });
});
