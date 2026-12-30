import { describe, expect, it } from "vitest";
import { ColorGradingEngine } from "./color-grading-engine";

type Rgb = [number, number, number];
const zero = () => [0, 0, 0, 0, 0, 0, 0, 0];
const turn = (hue: number, s: number, v: number): Rgb => {
  const f = (n: number) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
};
function grade(colours: Rgb[], hsl: Record<string, unknown>): Rgb[] {
  const data = new Uint8ClampedArray(colours.flatMap((c) => [...c, 255]));
  const engine = Object.create(ColorGradingEngine.prototype) as { hslPixels(d: Uint8ClampedArray, h: unknown): void };
  engine.hslPixels(data, { hue: zero(), saturation: zero(), luminance: zero(), smooth: true, ...hsl });
  return colours.map((_, i) => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]]);
}
const gap = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

describe("colour ranges", () => {
  it("leaves skin alone when reds change, and changes a red dress", () => {
    const reds = { hue: [-60, 0, 0, 0, 0, 0, 0, 0] };
    const skin: Rgb[] = [[222, 170, 150], [190, 130, 115], [120, 72, 60], [70, 34, 28], [150, 90, 102]];
    grade(skin, reds).forEach((c, i) => expect(gap(c, skin[i])).toBeLessThanOrEqual(6));
    const dress: Rgb[] = [[120, 12, 45], [190, 65, 97], [220, 20, 20]];
    grade(dress, reds).forEach((c, i) => expect(gap(c, dress[i])).toBeGreaterThan(25));
  });
  it("has no edge between neighbouring colours", () => {
    for (const range of [0, 1, 2]) {
      const saturation = zero();
      saturation[range] = -1;
      for (const s of [0.3, 0.6, 0.95]) {
        const ring = Array.from({ length: 360 }, (_, h) => turn(h, s, 0.8));
        const out = grade(ring, { saturation });
        for (let h = 1; h < 360; h++) expect(gap(out[h], out[h - 1])).toBeLessThanOrEqual(24);
      }
    }
  });
});
