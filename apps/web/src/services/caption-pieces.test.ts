import { describe, expect, it } from "vitest";
import { captionsForPieces, sourceSpans } from "./caption-pieces";

// An 11 s take, a word each second. The false start (0-2.8 s) and 6-7 s are cut.
const words = Array.from({ length: 11 }, (_, i) => ({ text: `w${i}`, startTime: i + 0.1, endTime: i + 0.6 }));
const source = [0, 4, 8].map((s) => ({
  id: `s${s}`,
  text: "",
  startTime: s,
  endTime: s + 3,
  words: words.filter((w) => w.startTime >= s && w.startTime < s + 4).slice(0, 4),
}));
const pieces = [
  { startTime: 0, inPoint: 2.8, duration: 3.2 },
  { startTime: 3.2, inPoint: 7, duration: 4 },
];

describe("caption pieces", () => {
  it("transcribes one stretch for a take, separate stretches for far-apart pieces", () => {
    expect(sourceSpans(pieces)).toEqual([{ from: 2.8, to: 11 }]);
    expect(sourceSpans([{ startTime: 0, inPoint: 0, duration: 10 }, { startTime: 10, inPoint: 500, duration: 5 }]))
      .toEqual([{ from: 0, to: 10 }, { from: 500, to: 505 }]);
  });

  it("captions every piece, drops cut words and splits a caption across a cut", () => {
    let n = 0;
    const out = captionsForPieces(source, pieces, () => `id${n++}`);
    expect(out.map((s) => s.text)).toEqual(["w3", "w4 w5", "w7", "w8 w9 w10"]);
    expect(out[2].startTime).toBeCloseTo(3.3);
  });
});
