import { describe, expect, it } from "vitest";
import { TextAnimationEngine } from "./text-animation";
import type { TextAnimationPreset, TextClip } from "./types";

const engine = new TextAnimationEngine();
const titleWith = (preset: TextAnimationPreset, saved = false): TextClip => {
  const animation = engine.createAnimationPreset(preset, 0.5, 0.5);
  return {
    id: "t", trackId: "x", startTime: 0, duration: 3, text: "Hello there",
    style: { fontSize: 60 },
    transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 2, y: 2 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
    keyframes: [],
    animation: saved ? { ...animation, params: { ...animation.params, v: undefined } } : animation,
  } as unknown as TextClip;
};
const at = (clip: TextClip, time: number) => engine.getAnimatedState(clip, time);

describe("a title comes in the way its name says", () => {
  it.each([
    ["slide-up", "y", 1],
    ["slide-down", "y", -1],
    ["slide-left", "x", 1],
    ["slide-right", "x", -1],
  ] as const)("%s", (preset, axis, side) => {
    const offset = (clip: TextClip) => at(clip, 0.1).transform.position[axis] - 0.5;
    expect(Math.sign(offset(titleWith(preset)))).toBe(side);
    // One saved before the names were followed goes on as it was.
    expect(Math.sign(offset(titleWith(preset, true)))).toBe(-side);
  });

  it("pop, scale and flip end at the title's own size", () => {
    for (const preset of ["pop", "scale", "flip"] as const) {
      expect(at(titleWith(preset), 1.5).transform.scale).toEqual({ x: 2, y: 2 });
    }
  });

  it("wave moves letters by a part of their size", () => {
    const reach = (clip: TextClip) =>
      Math.max(...[1, 1.2, 1.4].flatMap((t) => (at(clip, t).characterStates ?? []).map((c) => Math.abs(c.offsetY))));
    expect(reach(titleWith("wave"))).toBeGreaterThan(8);
    expect(reach(titleWith("wave", true))).toBeLessThan(1);
  });
});
