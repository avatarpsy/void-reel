import { describe, it, expect, vi } from "vitest";
import { AudioEngine } from "./audio-engine";

/**
 * A video with no audio track used to be re-read and re-demuxed on EVERY
 * audio chunk of an export (and leaked a demuxer each time), growing a long
 * nested film's export past 6 GB. A media item found silent once is skipped.
 */
describe("audio engine · silent media is remembered", () => {
  it("tries a silent video once, not once per export chunk", async () => {
    const engine = new AudioEngine() as any;
    const getAudioBuffer = vi.spyOn(engine, "getAudioBuffer").mockResolvedValue(null);
    vi.spyOn(engine, "shouldUseSegmentedAudioDecoding").mockReturnValue(false);
    const media = { id: "screen-rec", type: "video", blob: new Blob([new Uint8Array(8)]), metadata: { duration: 30 } };
    const clip = { audioTrackIndex: 0, timelineStartTime: 0, sourceTime: 0, duration: 15 };
    for (let chunk = 0; chunk < 100; chunk++) {
      await engine.renderClipToContext({} as OfflineAudioContext, media, clip, chunk * 15);
    }
    expect(getAudioBuffer).toHaveBeenCalledTimes(1);
    engine.clearCache();
    await engine.renderClipToContext({} as OfflineAudioContext, media, clip, 0);
    expect(getAudioBuffer).toHaveBeenCalledTimes(2);
  });

  it("disposes the demuxer when a video has no audio track (source)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./audio-engine.ts", import.meta.url), "utf8");
    expect(src).toMatch(/if \(!audioTrack\) \{\s*input\[Symbol\.dispose\]\?\.\(\);\s*return null;/);
  });
});
