import { describe, expect, it } from "vitest";
import { followScreenColours, h264NamesItsColours } from "./source-colour";

const hex = (s: string) => Uint8Array.from(s.match(/../g)!, (b) => parseInt(b, 16));
// avcC boxes of 640x360 files made with ffmpeg.
const UNNAMED = hex("0164001effe1001e6764001eacd940a02ff97016a04040a8000003000800000301e078b16cb001000668ebe3cb22c0fdf8f800");
const NAMED = hex("0164001effe1001e6764001eacd940a02ff97016a0202028000003000800000301e078b16cb001000668ebe3cb22c0fdf8f800");
const track = (config: object) => ({ getDecoderConfig: async (): Promise<unknown> => config });

describe("clips that do not name their colours", () => {
  it("reads the H.264 header", () => {
    expect(h264NamesItsColours(UNNAMED)).toBe(false);
    expect(h264NamesItsColours(NAMED)).toBe(true);
    expect(h264NamesItsColours(new Uint8Array(3))).toBe(true);
  });

  it("follows the screen only for small unnamed clips", async () => {
    const colour = async (c: object) => {
      const t = track({ codec: "avc1.64001e", codedHeight: 360, description: UNNAMED, ...c });
      await followScreenColours(t);
      return ((await t.getDecoderConfig()) as { colorSpace?: { matrix: string } }).colorSpace?.matrix;
    };
    expect(await colour({})).toBe("smpte170m");
    expect(await colour({ codedHeight: 720 })).toBeUndefined();
    expect(await colour({ description: NAMED })).toBeUndefined();
    expect(await colour({ colorSpace: { matrix: "bt709" } })).toBe("bt709");
  });
});
