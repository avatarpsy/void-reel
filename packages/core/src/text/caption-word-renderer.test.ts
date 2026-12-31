import { describe, it, expect } from "vitest";
import { renderCaptionWordHighlight } from "./caption-word-renderer";

const words = ["CRUMB", "HOUSE,", "BANJARA", "HILLS."].map((text, i) => ({ text, start: i, end: i + 1 }));

/** What was drawn: the scale the whole caption got, and each word's middle. */
function draw(opts: { wrap?: boolean; rowsUp?: boolean; canvasWidth?: number }) {
  const at: Array<[string, number, number]> = [];
  let pos: [number, number] = [0, 0];
  let scale = 1;
  let depth = 0;
  const ctx: any = {
    measureText: (t: string) => ({ width: t.length * 50 }),
    save: () => { depth++; }, restore: () => { depth--; },
    scale: (x: number) => { if (depth === 1) scale = x; },
    translate: (x: number, y: number) => { pos = [x, y]; },
    strokeText: () => {}, fillRect: () => {},
    fillText: (t: string) => { at.push([t, ...pos]); },
  };
  renderCaptionWordHighlight(ctx, words, 0.5, {
    color: "#fff", highlightColor: "#FFE600", fontSize: 100, centerY: 0, canvasWidth: 1080, ...opts,
  });
  return { at, scale, rows: [...new Set(at.map((w) => w[2]))] };
}

describe("a caption too wide for one line", () => {
  it("keeps one smaller line in a project that never asked for a size", () => {
    const d = draw({});
    expect(d.rows).toEqual([0]);
    expect(d.scale).toBeLessThan(1);
  });
  it("takes two even lines at its full size once a size was asked for", () => {
    const d = draw({ wrap: true });
    expect(d.scale).toBe(1);
    expect(d.rows).toEqual([-60, 60]);
    expect(d.at.filter((w) => w[2] === -60).map((w) => w[0])).toEqual(["CRUMB", "HOUSE,"]);
    expect(d.at.every((w) => Math.abs(w[1]) < 540)).toBe(true);
  });
  it("low in the frame its last line stays where the single line was", () => {
    expect(draw({ wrap: true, rowsUp: true }).rows).toEqual([-120, 0]);
  });
  it("stays on one line when it fits", () => {
    expect(draw({ wrap: true, canvasWidth: 4000 }).rows).toEqual([0]);
  });
});
