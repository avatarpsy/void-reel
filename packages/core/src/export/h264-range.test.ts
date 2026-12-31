import { describe, expect, it } from "vitest";
import { labelRange, streamIsFullRange } from "./h264-range";

const hex = (s: string) => new Uint8Array(s.match(/../g)!.map((b) => parseInt(b, 16)));
/** From the file an iPhone 15 Pro wrote on 31 Dec 2026. */
const IPHONE = hex("01640028ffe1000c27640028ac56804403c7974001000428ee3cb0fdf8f800");
/** The same with the range written in the stream: ffmpeg's own flag, off and on. */
const SAYS_NOT_FULL = hex("01640028ffe1000d27640028ac56804403c7979a0101000428ee3cb0fdf8f800");

describe("the range a file says its picture has", () => {
  it("reads it from the stream's own header", () => {
    expect(streamIsFullRange(IPHONE)).toBe(false);
    expect(streamIsFullRange(SAYS_NOT_FULL)).toBe(false);
    expect(streamIsFullRange(hex("01640028ffe1"))).toBeNull();
  });
  it("corrects the iPhone's label and keeps the rest of its colour", () => {
    const config: any = { codec: "avc1.640028", description: IPHONE,
      colorSpace: { primaries: "bt709", transfer: "iec61966-2-1", matrix: "bt709", fullRange: true } };
    labelRange(config);
    expect(config.colorSpace).toEqual({ primaries: "bt709", transfer: "iec61966-2-1", matrix: "bt709", fullRange: false });
  });
  it("leaves alone what it cannot read, other formats and a right label", () => {
    const full = { fullRange: true };
    for (const c of [{ codec: "avc1.640028", description: hex("0164"), colorSpace: full }, { codec: "vp09.00.10.08", description: IPHONE, colorSpace: full }] as any[]) {
      labelRange(c);
      expect(c.colorSpace).toBe(full);
    }
    expect(() => labelRange(undefined)).not.toThrow();
  });
});
