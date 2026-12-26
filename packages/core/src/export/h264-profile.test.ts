import { describe, expect, it } from "vitest";
import { h264Choice } from "./h264-profile";

/** A machine that writes these, as "codec" (either kind) or "codec kind". */
const can = (...what: string[]) => async (codec: string, kind: string) => what.includes(codec) || what.includes(`${codec} ${kind}`);
const reel = { width: 1080, height: 1920, frameRate: 30 };

describe("the H.264 a machine can write", () => {
  it("changes nothing on a computer that writes High in software", async () => {
    expect(await h264Choice(reel, can("avc1.640028", "avc1.4d0028"))).toEqual({ hardwareAcceleration: "prefer-software" });
  });
  it("uses Main, then Baseline, on a phone without High, never another format", async () => {
    expect(await h264Choice(reel, can("avc1.4d0028", "avc1.42e028"), true)).toEqual({ hardwareAcceleration: "no-preference", fullCodecString: "avc1.4d0028" });
    expect((await h264Choice(reel, can("avc1.42e028"), true))?.fullCodecString).toBe("avc1.42e028");
  });
  it("uses a phone's own chip when it has no software encoder", async () => {
    expect(await h264Choice(reel, can("avc1.640028 no-preference"), true)).toEqual({ hardwareAcceleration: "no-preference" });
    expect(await h264Choice(reel, can("avc1.640028 no-preference"))).toEqual({ hardwareAcceleration: "no-preference" });
  });
  it("asks for a level that holds the picture", async () => {
    expect((await h264Choice({ width: 720, height: 1280 }, can("avc1.4d001f")))?.fullCodecString).toBe("avc1.4d001f");
    expect((await h264Choice({ width: 2160, height: 3840 }, can("avc1.4d0033")))?.fullCodecString).toBe("avc1.4d0033");
  });
  it("says so when there is none", async () => {
    expect(await h264Choice(reel, can())).toBeNull();
  });
});
