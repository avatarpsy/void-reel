import { describe, it, expect } from "vitest";
import { speechRangesFrom } from "./auto-duck";

/**
 * Board films keep the narration INSIDE each nested sequence and the music on
 * the master. Auto-duck read the master's tracks only, found no voice, and the
 * music never dipped. The voice inside a nest must count, placed where the
 * nest plays it.
 */
describe("auto-duck hears narration inside nested sequences", () => {
  it("finds the voice inside a nest at its master time, clipped to the nest", () => {
    const project = {
      timeline: {
        tracks: [
          { id: "track-video", type: "video", name: "Video", clips: [
            { id: "inst-S", mediaId: "compound:S", metadata: { compoundClipId: "S" }, startTime: 100, duration: 8, inPoint: 1 },
          ] },
          { id: "track-music", type: "audio", name: "Background Music", clips: [{ id: "mu", startTime: 0, duration: 300 }] },
        ],
      },
      compoundClips: [{
        id: "S",
        content: { tracks: [
          { id: "track-narration", type: "audio", name: "Narration", clips: [
            { id: "n1", mediaId: "a", startTime: 0.5, duration: 3, inPoint: 0 },   // head cut by inPoint 1
            { id: "n2", mediaId: "b", startTime: 6, duration: 5, inPoint: 0 },     // tail cut at 9
          ] },
        ] },
      }],
    };
    const ranges = speechRangesFrom(project as never, { mergeGapSec: 0, excludeTrackId: "track-music" });
    expect(ranges).toEqual([{ start: 100, end: 102.5 }, { start: 105, end: 108 }]);
  });
});
