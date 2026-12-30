import { describe, expect, it } from "vitest";
import { applyChromaKey, boxBlur, maskAt, placeMasks } from "./picture-effects";

const W = 240, H = 240;
type C = [number, number, number];
const SCREEN: C = [60, 180, 75];

/** A screen that is darker to the right, a subject square in the middle, and a one-in-two mix row above it. */
function picture(subject: C, screen: C = SCREEN) {
  const d = new Uint8ClampedArray(W * H * 4);
  const lit = (x: number) => 1 - (0.35 * x) / W;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const inside = x > 80 && x < 160 && y > 80 && y < 160;
    const half = x > 80 && x < 160 && (y === 79 || y === 80);
    for (let k = 0; k < 3; k++) {
      const s = screen[k] * lit(x);
      d[(y * W + x) * 4 + k] = inside ? subject[k] : half ? (s + subject[k]) / 2 : s;
    }
    d[(y * W + x) * 4 + 3] = 255;
  }
  return d;
}
const at = (d: Uint8ClampedArray, x: number, y: number) => [...d.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];

describe("green screen", () => {
  it.each<[string, C]>([["skin", [205, 160, 130]], ["black hair", [20, 16, 14]], ["white shirt", [235, 235, 240]], ["blue shirt", [120, 150, 210]]])(
    "takes out an uneven real screen with the plain green key and keeps %s", (_, subject) => {
      const d = picture(subject);
      applyChromaKey(d, W, H, {});
      expect(at(d, 4, 4)[3]).toBe(0);
      expect(at(d, 230, 225)[3]).toBe(0);
      expect(at(d, 120, 120)).toEqual([...subject, 255]);
    });

  it("reads a half-covered pixel as half there and in the subject's own colour", () => {
    const d = picture([20, 16, 14]);
    applyChromaKey(d, W, H, { edgeSoftness: 0.12, spillSuppression: 0.5 });
    const [r, g, b, a] = at(d, 120, 80);
    expect(a).toBeGreaterThan(60);
    expect(a).toBeLessThan(200);
    expect(g - Math.max(r, b)).toBeLessThan(8);
  });

  it("takes the green light off the subject, and leaves it when spill is 0", () => {
    const lit: C = [200, 222, 203];
    const off = picture(lit), on = picture(lit);
    applyChromaKey(off, W, H, { spillSuppression: 0 });
    applyChromaKey(on, W, H, { spillSuppression: 1 });
    expect(at(off, 120, 120).slice(0, 3)).toEqual(lit);
    expect(at(on, 120, 120)[1] - at(on, 120, 120)[0]).toBeLessThan(5);
  });

  it("does the same for a blue screen", () => {
    const d = picture([205, 160, 130], [40, 70, 190]);
    applyChromaKey(d, W, H, { keyColor: { r: 0, g: 0, b: 1 } });
    expect(at(d, 4, 4)[3]).toBe(0);
    expect(at(d, 120, 120)[3]).toBe(255);
  });

  it("leaves a picture with no screen in it alone", () => {
    const d = picture([20, 16, 14], [150, 120, 100]);
    const before = d.slice();
    applyChromaKey(d, W, H, {});
    expect(d).toEqual(before);
  });
});

describe("box blur", () => {
  it("keeps an even field even up to the border", () => {
    expect([...boxBlur(new Float32Array(25).fill(1), 5, 5, 1.5)].every((v) => Math.abs(v - 1) < 1e-6)).toBe(true);
  });
});

describe("moving masks", () => {
  const motion = [
    { t: 1, x: 0.2, y: 0.5, width: 0.2, height: 0.2, rotation: 0 },
    { t: 3, x: 0.6, y: 0.5, width: 0.4, height: 0.2, rotation: 90 },
  ];
  it("is between its points by source time, and holds at both ends", () => {
    expect(maskAt({ motion }, 2)).toMatchObject({ x: 0.4, rotation: 45 });
    expect(maskAt({ motion }, 2).width).toBeCloseTo(0.3);
    expect(maskAt({ motion }, 0).x).toBe(0.2);
    expect(maskAt({ motion }, 9).x).toBe(0.6);
  });
  it("is placed for the renderer without touching the stored chain", () => {
    const chain = [{ id: "m", type: "mask", enabled: true, params: { motion } }];
    expect(placeMasks(chain, 2)[0].params).toMatchObject({ x: 0.4 });
    expect(chain[0].params).toEqual({ motion });
  });
});
