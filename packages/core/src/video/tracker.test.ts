import { describe, expect, it } from "vitest";
import { PatchTracker, type GrayFrame } from "./tracker";

const W = 320, H = 240;
const noise = (x: number, y: number, seed: number) => {
  const n = Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453;
  return n - Math.floor(n);
};
/** A soft random pattern, so it can be looked up between its samples. */
const pattern = (u: number, v: number, seed: number) => {
  const x = Math.floor(u), y = Math.floor(v), fx = u - x, fy = v - y;
  const top = noise(x, y, seed) * (1 - fx) + noise(x + 1, y, seed) * fx;
  const low = noise(x, y + 1, seed) * (1 - fx) + noise(x + 1, y + 1, seed) * fx;
  return 255 * (top * (1 - fy) + low * fy);
};
interface Thing { x: number; y: number; size: number }
function shot(thing: Thing | null, { wall = 1, cover = false } = {}): GrayFrame {
  const data = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = thing ? (x - thing.x) / thing.size : 9, v = thing ? (y - thing.y) / thing.size : 9;
    const on = Math.abs(u) < 0.5 && Math.abs(v) < 0.5;
    data[y * W + x] = on ? (cover ? 30 : pattern(u * 6 + 50, v * 6 + 50, 7)) : pattern(x / 25, y / 25, wall) * 0.6;
  }
  return { data, width: W, height: H };
}
const box = { x: 80, y: 80, width: 44, height: 44 };

describe("PatchTracker", () => {
  it("stays on a thing that moves and grows, to within a pixel", () => {
    const t = new PatchTracker(shot({ x: 80, y: 80, size: 50 }), box);
    for (let i = 1; i <= 40; i++) {
      const real = { x: 80 + i * 3.3, y: 80 + 25 * Math.sin(i / 8), size: 50 + i };
      const at = t.next(shot(real));
      expect(at.found).toBe(true);
      expect(Math.hypot(at.x - real.x, at.y - real.y)).toBeLessThan(1.2);
      expect(Math.abs(at.width / 44 / (real.size / 50) - 1)).toBeLessThan(0.05);
    }
  });

  it("says it is gone when something covers it, holds still, and takes it up again", () => {
    const t = new PatchTracker(shot({ x: 80, y: 80, size: 50 }), box);
    t.next(shot({ x: 82, y: 80, size: 50 }));
    for (let i = 0; i < 4; i++) {
      const at = t.next(shot({ x: 84, y: 80, size: 50 }, { cover: true }));
      expect(at.found).toBe(false);
      expect(at.x).toBeCloseTo(82, 0);
    }
    expect(t.next(shot({ x: 86, y: 80, size: 50 })).found).toBe(true);
  });

  it("stops for good at a cut, also when the next shot has the same thing in the same place", () => {
    const t = new PatchTracker(shot({ x: 80, y: 80, size: 50 }), box);
    expect(t.next(shot({ x: 81, y: 80, size: 50 })).found).toBe(true);
    expect(t.next(shot({ x: 81, y: 80, size: 50 }, { wall: 40 })).found).toBe(false);
    expect(t.next(shot({ x: 81, y: 80, size: 50 }, { wall: 40 })).found).toBe(false);
  });

  it("refuses a patch with nothing in it to hold on to", () => {
    const flat: GrayFrame = { data: new Uint8Array(W * H).fill(120), width: W, height: H };
    expect(PatchTracker.canFollow(flat, box)).toBe(false);
    expect(PatchTracker.canFollow(shot({ x: 80, y: 80, size: 50 }), box)).toBe(true);
  });
});
