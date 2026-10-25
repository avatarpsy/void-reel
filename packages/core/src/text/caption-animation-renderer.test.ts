import { describe, expect, it } from "vitest";
import { renderAnimatedCaption } from "./caption-animation-renderer";
import type { Subtitle } from "../types/timeline";

const caption = (words: Array<[string, number, number]>): Subtitle => ({
  id: "c",
  text: words.map((w) => w[0]).join(" "),
  startTime: 0,
  endTime: 99,
  words: words.map(([text, startTime, endTime]) => ({ text, startTime, endTime })),
  animationStyle: "word-highlight",
  style: { fontFamily: "", fontSize: 54, color: "#fff", backgroundColor: "transparent", position: "bottom", highlightColor: "#FF4FB8" },
});

const lit = (s: Subtitle, t: number) =>
  renderAnimatedCaption(s, t).segments.filter((x) => x.style === "highlighted").map((x) => x.text);

describe("word-highlight", () => {
  // "the identity people follow": back-to-back word timings
  const s = caption([["the", 0, 0.2], ["identity", 0.2, 0.62], ["people", 0.62, 0.95], ["follow.", 0.95, 1.4]]);

  it("lights exactly one word when words are back to back", () => {
    for (let t = 0; t <= 1.45; t += 0.01) expect(lit(s, t).length).toBeLessThanOrEqual(1);
    expect(lit(s, 0.65)).toEqual(["people"]);
    expect(lit(s, 0.61)).toEqual(["identity"]);
  });

  it("keeps a word lit for its short tail across a pause, and the last word after it ends", () => {
    const p = caption([["one", 0, 0.3], ["two", 0.6, 0.9]]);
    expect(lit(p, 0.35)).toEqual(["one"]);
    expect(lit(p, 0.45)).toEqual([]);
    expect(lit(p, 0.95)).toEqual(["two"]);
    expect(lit(p, 1.05)).toEqual([]);
  });
});
