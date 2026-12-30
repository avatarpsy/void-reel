import { describe, expect, it } from "vitest";
import { h264Choice } from "./h264-profile";

const can = (...what: string[]) => async (codec: string) => what.includes(codec);
const reel = { width: 1080, height: 1920, frameRate: 30 };

describe("the H.264 a machine can write", () => {
  it("is High where there is High", async () => {
    expect(await h264Choice(reel, can("avc1.640028", "avc1.4d0028"))).toEqual({});
  });
  it("is Main, then Baseline, without High, never another format", async () => {
    expect(await h264Choice(reel, can("avc1.4d0028", "avc1.42e028"))).toEqual({ fullCodecString: "avc1.4d0028" });
    expect((await h264Choice(reel, can("avc1.42e028")))?.fullCodecString).toBe("avc1.42e028");
  });
  it("asks for a level that holds the picture", async () => {
    expect((await h264Choice({ width: 720, height: 1280 }, can("avc1.4d001f")))?.fullCodecString).toBe("avc1.4d001f");
    expect((await h264Choice({ width: 2160, height: 3840 }, can("avc1.4d0033")))?.fullCodecString).toBe("avc1.4d0033");
  });
  it("says so when there is none", async () => {
    expect(await h264Choice(reel, can())).toBeNull();
  });
});
