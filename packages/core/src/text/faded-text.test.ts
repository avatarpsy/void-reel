import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { titleEngine } from "./title-engine";
import { renderCaptionWordHighlight } from "./caption-word-renderer";
import type { TextClip } from "./types";

/** A canvas that paints text as Safari does: with a shadow it is at full strength, whatever globalAlpha says. */
class SafariCanvas {
  strongest = 0;
  context: any;
  constructor(public width: number, public height: number) { this.context = contextOf(this); }
  getContext() { return this.context; }
}
function contextOf(canvas: SafariCanvas): any {
  const start = { globalAlpha: 1, shadowColor: "transparent", filter: "none", font: "", fillStyle: "", strokeStyle: "", textAlign: "", textBaseline: "", lineWidth: 1, lineJoin: "", miterLimit: 10 };
  const kept: any[] = [];
  const ctx: any = {
    ...start, canvas,
    save: () => { kept.push(Object.fromEntries(Object.keys(start).map((k) => [k, ctx[k]]))); },
    restore: () => { Object.assign(ctx, kept.pop()); },
    fillText: () => { canvas.strongest = Math.max(canvas.strongest, ctx.shadowColor === "transparent" ? ctx.globalAlpha : 1); },
    strokeText: () => {}, translate: () => {}, rotate: () => {}, scale: () => {}, setTransform: () => {}, getTransform: () => ({}), fillRect: () => {},
    measureText: (t: string) => ({ width: t.length * 10 }),
    drawImage: (from: SafariCanvas) => { canvas.strongest = Math.max(canvas.strongest, from.strongest * ctx.globalAlpha); },
  };
  return ctx;
}

const real = (globalThis as any).OffscreenCanvas;
beforeEach(() => { (globalThis as any).OffscreenCanvas = SafariCanvas; });
afterEach(() => { (globalThis as any).OffscreenCanvas = real; });

const title = (shadowColor?: string): TextClip => ({
  id: "t", trackId: "x", startTime: 0, duration: 3, text: "Our garden trip",
  transform: { position: { x: 0.5, y: 0.3 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
  keyframes: [
    { id: "a", time: 0, property: "opacity", value: 0, easing: "linear" }, { id: "b", time: 0.5, property: "opacity", value: 1, easing: "linear" },
  ],
  style: { fontFamily: "DM Serif Display", fontSize: 100, fontWeight: 700, fontStyle: "normal", color: "#F5E6C8", textAlign: "center", verticalAlign: "middle", lineHeight: 1.16, letterSpacing: 0, shadowColor, shadowBlur: 12 },
} as unknown as TextClip);
const seen = (clip: TextClip, t: number) => {
  const c = new SafariCanvas(1080, 1920);
  titleEngine.drawText(c.getContext(), clip, 1080, 1920, t);
  return c.strongest;
};

describe("text seen only in part, on an iPhone", () => {
  for (const shadow of ["rgba(0,0,0,0.5)", undefined]) {
    it(`a title ${shadow ? "with" : "without"} a shadow fades in`, () => {
      expect([0.1, 0.25, 0.4].map((t) => +seen(title(shadow), t).toFixed(2))).toEqual([0.2, 0.5, 0.8]);
      expect(seen(title(shadow), 1)).toBe(1);
    });
  }
  it("so does each letter of a title that comes in letter by letter", () => {
    const clip = { ...title("rgba(0,0,0,0.5)"), keyframes: [], animation: { preset: "wave", params: {}, inDuration: 0.5, outDuration: 0.5 } } as unknown as TextClip;
    expect(seen(clip, 1)).toBe(1);
  });
  it("and a caption's word that is not there yet", () => {
    const words = [{ text: "Hi", start: 0, end: 1 }, { text: "there", start: 1, end: 2 }];
    const draw = (shadowColor: string) => {
      const c = new SafariCanvas(1080, 1920), ctx = c.getContext();
      const each: number[] = [];
      const fill = ctx.fillText, image = ctx.drawImage;
      ctx.fillText = (...a: unknown[]) => { c.strongest = 0; fill(...a); each.push(c.strongest); };
      ctx.drawImage = (...a: unknown[]) => { c.strongest = 0; image(...a); each.push(c.strongest); };
      ctx.shadowColor = shadowColor;
      renderCaptionWordHighlight(ctx, words, 0.1, { color: "#fff", highlightColor: "#FFE600", fontSize: 100, centerY: 0, animationStyle: "karaoke" } as any);
      return each;
    };
    expect(draw("rgba(0,0,0,0.5)")).toEqual(draw("transparent"));
  });
});
