import { describe, expect, it } from "vitest";
import type { Keyframe, Transform } from "../types/timeline";
import { animateTransform, decodeSize, drawPicture, fitPicture, leavesBars } from "./picture-draw";

const base: Transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };

describe("where a picture lands", () => {
  it("fits, fills, stretches or keeps its own size", () => {
    expect(fitPicture(1000, 1000, 1920, 1080)).toEqual({ width: 1080, height: 1080 });
    expect(fitPicture(1000, 1000, 1920, 1080, "cover")).toEqual({ width: 1920, height: 1920 });
    expect(fitPicture(1000, 1000, 1920, 1080, "stretch")).toEqual({ width: 1920, height: 1080 });
    expect(fitPicture(1000, 1000, 1920, 1080, "none")).toEqual({ width: 1000, height: 1000 });
  });

  it("fills by itself when the shapes are within 3%, unless told otherwise", () => {
    expect(leavesBars(416, 752, 1080, 1920)).toBe(false);
    expect(leavesBars(416, 752, 1080, 1920, "contain")).toBe(true);
    expect(leavesBars(1000, 1000, 1080, 1920)).toBe(true);
    expect(leavesBars(1000, 1000, 1080, 1920, "cover")).toBe(false);
  });

  it("is the same whatever size the picture was decoded at", () => {
    const drawn = (width: number, height: number) => {
      const calls: number[][] = [];
      const ctx = { save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, drawImage: (...a: number[]) => calls.push(a.slice(5)) };
      drawPicture(ctx as never, { width, height } as never, { ...base, crop: { x: 0, y: 0, width: 0.5, height: 1 } }, 1080, 1920);
      return calls[0];
    };
    expect(drawn(2160, 3840)).toEqual(drawn(540, 960));
  });

  it("decodes enough to fill the frame, never more than the file has, and never with bars", () => {
    expect(decodeSize(3840, 2160, { width: 1080, height: 1920 })).toEqual({ width: 3413, height: 1920 });
    expect(decodeSize(640, 360, { width: 1080, height: 1920 })).toEqual({ width: 640, height: 360 });
  });
});

describe("animated transform", () => {
  const k = (property: string, time: number, value: number): Keyframe => ({ id: `${property}${time}`, property, time, value, easing: "linear" });
  it("moves what has keyframes and leaves the rest", () => {
    const t = animateTransform(base, [k("position.x", 0, 0), k("position.x", 2, 100), k("rotate3d.y", 0, 0), k("rotate3d.y", 2, 90)], 1);
    expect(t.position).toEqual({ x: 50, y: 0 });
    expect(t.rotate3d).toEqual({ x: 0, y: 45, z: 0 });
    expect(t.scale).toBe(base.scale);
  });
  it("is the same object without keyframes", () => expect(animateTransform(base, [], 1)).toBe(base));
});
