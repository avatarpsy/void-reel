import { describe, expect, it } from "vitest";
import { emphasisAt } from "./emphasis";

const move = (type: "flicker" | "vibrate") =>
  ({ type, speed: 1, intensity: 1, loop: true }) as const;

describe("an emphasis move", () => {
  it.each(["flicker", "vibrate"] as const)("%s is the same each time it is drawn", (type) => {
    const run = () => Array.from({ length: 300 }, (_, i) => emphasisAt(move(type), i / 30));
    expect(run()).toEqual(run());
  });

  it("flicker still dips about one frame in ten", () => {
    const dips = Array.from({ length: 3000 }, (_, i) => emphasisAt(move("flicker"), i / 30)).filter(
      (state) => state.opacity < 1,
    ).length;
    expect(dips).toBeGreaterThan(200);
    expect(dips).toBeLessThan(400);
  });

  it("vibrate shakes both ways round the middle", () => {
    const x = Array.from({ length: 3000 }, (_, i) => emphasisAt(move("vibrate"), i / 30).offsetX);
    expect(Math.abs(x.reduce((a, b) => a + b, 0) / x.length)).toBeLessThan(0.0005);
    expect(Math.min(...x)).toBeLessThan(-0.009);
    expect(Math.max(...x)).toBeGreaterThan(0.009);
  });
});
